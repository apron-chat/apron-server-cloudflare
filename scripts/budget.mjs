import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { ACCOUNT_USAGE_POLICY, ADMISSION_BUDGET, DEFAULT_LIMITS, PLAN } from '../src/budget.ts';
import { loadConfig } from '../src/config.ts';
import { DATASET_PATTERN } from '../src/active-users.ts';

const root = new URL('../', import.meta.url);
const begin = '# BEGIN GENERATED ADMISSION BUDGET';
const end = '# END GENERATED ADMISSION BUDGET';
/** The production Worker's only static assets, and the build that makes them (scripts/wallet-connect.mjs). */
const WALLETCONNECT_ASSETS = './dist/assets';
const WALLETCONNECT_BUILD = 'node scripts/wallet-connect.mjs';

export function validateAdmission(admission = ADMISSION_BUDGET, limits = DEFAULT_LIMITS) {
	for (const [name, value] of Object.entries(admission)) {
		if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive safe integer`);
	}
	if (admission.workerWindowSeconds !== 60) throw new Error('Worker attempt budget is per minute');
	if (admission.requestsPerIpMinute < limits.connectionAdmissionsPerIpMinute) {
		throw new Error('Attempt budget must allow the configured per-IP connection admissions');
	}
	if (admission.requestsPerIpv6PrefixMinute < admission.requestsPerIpMinute) {
		throw new Error('An IPv6 /48 must be allowed at least one address\'s attempts');
	}
	if (admission.objectRequestsPerLocationMinute < Math.max(admission.requestsPerIpv6PrefixMinute, limits.openConnections)) {
		throw new Error('A location must be allowed a /48\'s attempts and a reconnect of every open connection');
	}
	if (!Number.isSafeInteger(admission.liveReadsPerLocationMinute) || admission.liveReadsPerLocationMinute < admission.requestsPerIpMinute) {
		throw new Error('A location must be allowed at least one address\'s live text reads');
	}
	if (admission.edgeWindowSeconds !== 10 || admission.edgeBlockSeconds !== 10) {
		throw new Error('Free WAF supports only 10-second counting and mitigation windows');
	}
}

export function validateEdgeStop(edgeStop) {
	for (const [name, value] of Object.entries(edgeStop)) {
		if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive safe integer`);
	}
	if (edgeStop.floodRequestsPerColoMinute % edgeStop.floodSampleEvery !== 0) {
		throw new Error('floodRequestsPerColoMinute must be a whole number of samples');
	}
}

/**
 * The generated rate-limiter bindings: the attempt limits per address
 * (`namespaces.attempts`), per IPv6 /48 (`prefix`) and per location
 * (`location`), all three always, since the Worker refuses every connection
 * without any of them. `flood`, for a plan with an edge stop, adds the sampled
 * per-location counter the Worker trips the stop on. `previews`, for a Worker
 * with Previews, repeats them all under `[[previews.ratelimits]]`, since
 * Previews inherit no bindings, in namespaces of their own
 * (`previews.namespaces`, and `previews.flood` for the flood counter), so a
 * Preview's traffic never spends production's limits.
 */
export function renderBinding(namespaces, admission = ADMISSION_BUDGET, flood = undefined, previews = undefined) {
	validateAdmission(admission);
	const ids = checkNamespaces(namespaces, flood && flood.namespace, flood);
	let previewTables = '';
	if (previews) {
		const previewIds = checkNamespaces(previews.namespaces, flood && previews.flood, flood);
		if (previewIds.some((id) => ids.includes(id))) throw new Error('Previews need namespace IDs distinct from production\'s');
		previewTables = `
# Previews: the same limits, counted apart from production's.
${limitTables('previews.ratelimits', previews.namespaces, admission, flood && { ...flood, namespace: previews.flood })}`;
	}
	return `${begin}
# Edit src/budget.ts, then run npm run budget:generate.
${limitTables('ratelimits', namespaces, admission, flood)}${previewTables}
${end}`;
}

/** The namespace IDs of one set of limiters, checked: integers, all distinct. */
function checkNamespaces(namespaces, floodNamespace, flood) {
	const ids = [namespaces?.attempts, namespaces?.prefix, namespaces?.location, namespaces?.live];
	if (!ids.every((id) => typeof id === 'string' && /^[1-9]\d*$/.test(id)) || new Set(ids).size !== ids.length) {
		throw new Error('The attempt limits need four distinct integer namespace IDs');
	}
	if (!flood) return ids;
	validateEdgeStop(flood.edgeStop);
	if (typeof floodNamespace !== 'string' || !/^[1-9]\d*$/.test(floodNamespace) || ids.includes(floodNamespace)) {
		throw new Error('The flood counter needs a distinct integer namespace ID');
	}
	return [...ids, floodNamespace];
}

/** The rate-limiter tables of one set of limiters, under `table` (`ratelimits` or `previews.ratelimits`). */
function limitTables(table, namespaces, admission, flood) {
	const floodTable = flood ? `
[[${table}]]
name = "FLOOD_WATCH"
namespace_id = "${flood.namespace}"
simple = { limit = ${flood.edgeStop.floodRequestsPerColoMinute / flood.edgeStop.floodSampleEvery}, period = 60 }` : '';
	return `[[${table}]]
name = "CONNECTION_ATTEMPTS"
namespace_id = "${namespaces.attempts}"
simple = { limit = ${admission.requestsPerIpMinute}, period = ${admission.workerWindowSeconds} }
[[${table}]]
name = "PREFIX_ATTEMPTS"
namespace_id = "${namespaces.prefix}"
simple = { limit = ${admission.requestsPerIpv6PrefixMinute}, period = ${admission.workerWindowSeconds} }
[[${table}]]
name = "LOCATION_ATTEMPTS"
namespace_id = "${namespaces.location}"
simple = { limit = ${admission.objectRequestsPerLocationMinute}, period = ${admission.workerWindowSeconds} }
[[${table}]]
name = "LIVE_READS"
namespace_id = "${namespaces.live}"
simple = { limit = ${admission.liveReadsPerLocationMinute}, period = ${admission.workerWindowSeconds} }${floodTable}`;
}

/**
 * The zone rules for the server's hostname. With `mediaHostname`, the
 * bucket's public domain for uploads, `write_url` requests (`PUT` and its
 * preflight on `/w/`) are allowed and the budget stop blocks both hosts,
 * and a response header rule sends `X-Content-Type-Options: nosniff` with
 * every file the bucket serves, so that no page can load an uploaded text as
 * a script (the deployment then sets `MEDIA_NOSNIFF`, src/config.ts).
 * With `liveText`, `write_url` requests are allowed too, and the reads of a
 * live text's `url` (`GET`, `HEAD` and a preflight on `/live/`). With
 * `relatedOrigins`, where the server's hostname is its `AUTH_PASSKEY_RP_ID`, `GET` and
 * `HEAD` of `/.well-known/webauthn`, the passkey related origins, are too.
 * With `liveText`, a configuration rule turns off the edge's request body
 * buffering for `PUT` on `/w/`, which would otherwise hold a slow writer's
 * first bytes, such as typed keys, until more arrive.
 * With `signIn`, where the server's hostname is its `AUTH_PASSKEY_RP_ID` or under it, the
 * sign-in pages are allowed too: with `signIn.passkey` (unless false; the
 * passkey page, `AUTH_PASSKEY_PAGE`) `GET`, `HEAD` and `POST` of `/passkey`
 * and its begin and finish (the page is a `GET`, the others `POST`s), and with `signIn.external` (`AUTH_EXTERNAL`)
 * `GET`, `HEAD`, `POST` and `OPTIONS` under `/oauth/` and of the
 * authorization server metadata: by prefix, whichever ways it goes
 * (`AUTH_SIWE`, `AUTH_BLUESKY`), so switching one needs no new rule; a
 * path or method the Worker doesn't serve is a 404 or 405 there, which
 * reads no storage.
 * With `webClient`, the production config's `CLIENT_URL` (link.apron.chat
 * unless it says otherwise), a redirect rule sends a browser that opens the
 * server's address as a page (a `GET /` that is neither a WebSocket
 * handshake nor a connection status probe, which `apron_invalid_request`
 * would block) there with the server prefilled, as the Worker does, before
 * the block and without invoking the Worker.
 * With `previews`, the Worker's Previews on a custom domain
 * (`previews.hostname`, served as `<preview>.<hostname>`), every rule
 * scoped to the server's hostname covers the Preview hosts too, so a
 * Preview is no less protected than production: `apron_invalid_request`
 * lets through on them what their own configuration serves
 * (`previews.liveText`, `previews.signIn`, `previews.remote`, as above;
 * what both hosts let through once, and the rest under its host), and the
 * admission shutdown, the budget stop and the browser redirect take them
 * as well. With `remote` (`REMOTE_SELF`, extension `ext:remote`), `POST`
 * of `/remote/wake/<key>`, an owner's webhook call for this server's
 * mirror rooms, is allowed too.
 */
export function renderEdgeRules(hostname, admission = ADMISSION_BUDGET, mediaHostname = undefined, liveText = false, relatedOrigins = false, webClient = undefined, signIn = undefined, previews = undefined, remote = false) {
	validateAdmission(admission);
	const host = `http.host eq ${JSON.stringify(hostname)}`;
	if (previews && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(previews.hostname ?? '')) throw new Error('Previews need a custom domain host name');
	const previewHost = previews && `ends_with(http.host, ${JSON.stringify(`.${previews.hostname}`)})`;
	const everyHost = previewHost ? `${host} or ${previewHost}` : host;
	const handshake = 'any(lower(http.request.headers["upgrade"][*])[*] eq "websocket")';
	const probe = 'any(http.request.uri.args["apron_connection_status"][*] eq "1")';
	const { clauses, allowed } = edgeAllowances({ mediaHostname, liveText, relatedOrigins, signIn, remote });
	const previewAllowances = previews && edgeAllowances({ liveText: previews.liveText, signIn: previews.signIn, remote: previews.remote });
	// Both hosts in one rule (a Free zone has five custom rules): what both let through once, and what only one does under its host.
	const shared = previewAllowances ? clauses.filter((clause) => previewAllowances.clauses.includes(clause)) : clauses;
	const under = (hostExpression, own) => {
		const left = own.filter((clause) => !shared.includes(clause));
		return left.length ? [`(${hostExpression} and ${left.length > 1 ? `(${left.join(' or ')})` : left[0]})`] : [];
	};
	const passes = previewAllowances ? [...under(host, clauses), ...under(previewHost, previewAllowances.clauses), ...shared] : clauses;
	const scope = `(${everyHost})${passes.length ? ` and not ${passes.length > 1 ? `(${passes.join(' or ')})` : passes[0]}` : ''}`;
	const list = (names) => `${names.slice(0, -1).join(', ')}${names.length > 2 ? ',' : ''} and ${names[names.length - 1]}`;
	const stopped = (mediaHostname ? `http.host in {${JSON.stringify(hostname)} ${JSON.stringify(mediaHostname)}}` : host) + (previewHost ? ` or ${previewHost}` : '');
	return {
		custom: {
			phase: 'http_request_firewall_custom',
			rules: [
				{
					ref: 'apron_invalid_request',
					description: `Apron: allow ${list(allowed)}${previews ? `; on Previews, ${list(previewAllowances.allowed)}` : ''}`,
					expression: `${scope} and (http.request.method ne "GET" or not http.request.uri.path in {"/" "/ws"} or (not ${handshake} and not ${probe}))`,
					action: 'block', enabled: true,
				},
				{
					ref: 'apron_admission_off',
					description: 'Apron: emergency admission shutdown (enable manually)',
					expression: everyHost,
					action: 'block', enabled: false,
				},
				...(mediaHostname ? [{
					ref: 'apron_media_invalid',
					description: 'Apron: the upload bucket serves only GET and HEAD of object keys, without a query string that would skip the cache',
					expression: `(http.host eq ${JSON.stringify(mediaHostname)}) and (not http.request.method in {"GET" "HEAD"} or http.request.uri.query ne "" or not (starts_with(http.request.uri.path, "/f/") or starts_with(http.request.uri.path, "/a/") or starts_with(http.request.uri.path, "/e/")))`,
					action: 'block', enabled: true,
				}] : []),
				{
					ref: 'apron_budget_stop',
					description: 'Apron: budget stop (the budget guard turns it on and off; leave it to the guard)',
					expression: stopped,
					action: 'block', enabled: false,
				},
			],
		},
		...(mediaHostname ? {
			headers: {
				phase: 'http_response_headers_transform',
				rules: [{
					ref: 'apron_media_nosniff',
					description: 'Apron: the upload bucket\'s files are never sniffed, so a text upload can\'t run as a script',
					expression: `http.host eq ${JSON.stringify(mediaHostname)}`,
					action: 'rewrite', enabled: true,
					action_parameters: { headers: { 'X-Content-Type-Options': { operation: 'set', value: 'nosniff' } } },
				}],
			},
		} : {}),
		...(liveText ? {
			config: {
				phase: 'http_config_settings',
				rules: [{
					ref: 'apron_write_streaming',
					description: 'Apron: stream write_url bodies to the Worker as they arrive (live text)',
					expression: `(${previews?.liveText ? everyHost : host}) and http.request.method eq "PUT" and starts_with(http.request.uri.path, "/w/")`,
					action: 'set_config', enabled: true,
					action_parameters: { request_body_buffering: 'none' },
				}],
			},
		} : {}),
		...(webClient ? {
			redirect: {
				phase: 'http_request_dynamic_redirect',
				rules: [{
					ref: 'apron_browser_redirect',
					description: 'Apron: send a browser opening the server as a page to CLIENT_URL, with the server prefilled, as the Worker does',
					expression: `(${everyHost}) and http.request.method eq "GET" and http.request.uri.path eq "/" and not ${handshake} and not ${probe}`,
					action: 'redirect', enabled: true,
					action_parameters: {
						from_value: {
							status_code: 302,
							target_url: { expression: webClientTarget(webClient) },
							preserve_query_string: false,
						},
					},
				}],
			},
		} : {}),
		// Free WAF cannot scope a rate-limiting rule by hostname. Keep this
		// optional rule disabled until its effect on the entire zone is approved.
		optionalZoneRateLimit: {
			phase: 'http_ratelimit',
			rules: [{
				ref: 'apron_connection_attempts',
				description: 'Optional: limits / and /ws across ALL hostnames in the zone',
				expression: 'http.request.uri.path in {"/" "/ws"}',
				action: 'block', enabled: false,
				ratelimit: {
					characteristics: ['cf.colo.id', 'ip.src'],
					period: admission.edgeWindowSeconds,
					requests_per_period: admission.edgeRequestsPerIpWindow,
					mitigation_timeout: admission.edgeBlockSeconds,
				},
			}],
		},
	};
}

/**
 * What `apron_invalid_request` lets through on a host, as `(...)` clauses
 * to be or'd (`clauses`), and their names for its description (`allowed`).
 * Sign-in is matched by its paths' prefix and every method it uses, not
 * path by path: what a switch turns off answers 404 at the Worker, and the
 * rule needn't change with AUTH_SIWE or AUTH_BLUESKY.
 */
function edgeAllowances({ mediaHostname, liveText, relatedOrigins, signIn, remote }) {
	const passkeyPage = signIn && signIn.passkey !== false;
	const clauses = [
		...(mediaHostname || liveText ? ['(http.request.method in {"PUT" "OPTIONS"} and starts_with(http.request.uri.path, "/w/"))'] : []),
		...(liveText ? ['(http.request.method in {"GET" "HEAD" "OPTIONS"} and starts_with(http.request.uri.path, "/live/"))'] : []),
		...(relatedOrigins ? ['(http.request.method in {"GET" "HEAD"} and http.request.uri.path eq "/.well-known/webauthn")'] : []),
		...(passkeyPage ? ['(http.request.method in {"GET" "HEAD" "POST"} and http.request.uri.path in {"/passkey" "/passkey/begin" "/passkey/finish"})'] : []),
		...(signIn?.external ? ['(http.request.method in {"GET" "HEAD" "POST" "OPTIONS"} and (starts_with(http.request.uri.path, "/oauth/") or http.request.uri.path in {"/.well-known/oauth-authorization-server" "/oauth-client-metadata.json"}))'] : []),
		...(remote ? ['(http.request.method eq "POST" and starts_with(http.request.uri.path, "/remote/wake/"))'] : []),
	];
	const allowed = ['WebSocket handshakes', 'connection status probes', ...(mediaHostname ? ['upload writes'] : []), ...(liveText ? ['live text'] : []), ...(relatedOrigins ? ['passkey related origins'] : []), ...(passkeyPage ? ['the passkey page'] : []), ...(signIn?.external ? ['external sign-in'] : []), ...(remote ? ['mirror webhook calls'] : [])];
	return { clauses, allowed };
}

/**
 * The redirect target, as a rules expression: `CLIENT_URL` with the
 * request's own host prefilled as the server, so the rule names no host.
 * The page reads `server`, a `wss:` URL, from the fragment, which never
 * reaches its host.
 */
export function webClientTarget(webClient) {
	const url = new URL(webClient);
	if (url.protocol !== 'https:' || url.hash || url.username || url.password || /["\\]/.test(url.href)) {
		throw new Error('CLIENT_URL must be an https URL without a fragment or user info for the edge redirect');
	}
	return `concat(${JSON.stringify(`${url.href}#server=wss://`)}, http.host, "/")`;
}

export function replaceBinding(source, binding) {
	if (source.includes(begin)) {
		const start = source.indexOf(begin);
		const finish = source.indexOf(end, start);
		if (finish < 0 || source.indexOf(begin, start + begin.length) >= 0) throw new Error('Malformed generated budget block');
		return source.slice(0, start) + binding + source.slice(finish + end.length);
	}
	return `${source.trimEnd()}\n\n${binding}\n`;
}

/**
 * A Wrangler config as Wrangler reads it: TOML text, parsed (smol-toml, the
 * parser Wrangler uses), or a table already parsed, as it is.
 */
export function wranglerConfig(source) {
	return typeof source === 'string' ? parseToml(source) : (source ?? {});
}

const isTable = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const tables = (value) => (Array.isArray(value) ? value.filter(isTable) : []);

/**
 * A Wrangler config split in two: `production`, everything but `previews`,
 * and `previews`, that table as a config of its own (`[previews.vars]` as
 * `vars`), so the checks here read either alike; undefined where there is
 * none. Each is a parsed config.
 */
export function splitPreviews(source) {
	const { previews, ...production } = wranglerConfig(source);
	if (previews !== undefined && !isTable(previews)) throw new Error('previews must be a table');
	return { production, previews };
}

/**
 * The custom domains in a Wrangler config's top-level `routes`: each
 * `pattern`, whether it serves production (`enabled`, default true) and
 * whether it serves Previews (`previews_enabled`, default false).
 */
export function customDomains(source) {
	return tables(wranglerConfig(source).routes)
		.filter((route) => route.custom_domain === true && typeof route.pattern === 'string')
		.map((route) => ({ pattern: route.pattern, enabled: route.enabled !== false, previews: route.previews_enabled === true }));
}

function configName(config, file) {
	if (typeof config.name !== 'string' || !config.name) throw new Error(`${file} must define a Worker name`);
	return config.name;
}

export function validateDeploymentConfiguration({ development, production: source, packageJson, workflow, budgetGuard = false, uploads = false, logSampleRate }) {
	// Production's own settings; the Previews' are checked apart (validatePreviews).
	const { production, previews } = splitPreviews(source);
	validatePreviews(production, previews);
	validateMetricsDataset(production, 'production');
	if (previews) validateMetricsDataset(previews, 'Previews');
	const vars = wranglerVars(production);
	if (configName(wranglerConfig(development), 'wrangler.toml') === configName(production, 'wrangler.production.toml')) {
		throw new Error('Development and production Worker names must be distinct');
	}
	if (production.workers_dev !== false) throw new Error('Production Wrangler config must disable workers.dev');
	if (production.preview_urls !== false) throw new Error('Production Wrangler config must disable preview URLs');
	// Static assets are served ahead of the Worker, so one at `/` would answer the WebSocket upgrade's
	// path: the only ones are the sign-in page's WalletConnect script, built into dist/assets/oauth.
	if (production.assets !== undefined && !(Object.keys(production.assets).join() === 'directory' && production.assets.directory === WALLETCONNECT_ASSETS)) {
		throw new Error(`Production Worker must not bind static assets other than ${WALLETCONNECT_ASSETS} (scripts/wallet-connect.mjs)`);
	}
	if (production.assets !== undefined && production.build?.command !== WALLETCONNECT_BUILD) throw new Error(`Production static assets need [build] command = "${WALLETCONNECT_BUILD}"`);
	// The server's own domain, whichever it is: a route and PUBLIC_ORIGIN, where
	// the URLs it gives out point, must agree, so a change to only one is caught.
	const origins = customDomains(production).filter((domain) => domain.enabled).map((domain) => `https://${domain.pattern}`);
	if (!origins.length) throw new Error('Production Wrangler config must have an enabled custom domain in routes');
	const publicOrigin = String(vars.PUBLIC_ORIGIN ?? '').trim();
	if (publicOrigin && !origins.includes(publicOrigin)) {
		throw new Error(`Production PUBLIC_ORIGIN (${publicOrigin}) must be the origin of an enabled custom domain in routes (${origins.join(', ')})`);
	}
	if (!packageJson?.scripts?.deploy?.includes('--config wrangler.production.toml')) {
		throw new Error('The package deploy script must select wrangler.production.toml');
	}
	if (!/^\s*(?:-\s+)?run:\s*npm run deploy\s*$/m.test(workflow ?? '')) {
		throw new Error('The deploy workflow must use the guarded package deploy script');
	}
	// A plan that bills past its included usage relies on the budget guard,
	// which needs its minute cron and the zone it controls.
	if (budgetGuard) {
		if (!(production.triggers?.crons ?? []).includes('* * * * *')) {
			throw new Error('Production Wrangler config must run the budget guard every minute');
		}
		if (typeof vars.ZONE_ID !== 'string' || !/^[0-9a-f]{32}$/.test(vars.ZONE_ID)) {
			throw new Error('Production Wrangler config must set ZONE_ID for the budget guard');
		}
	}
	// The budget guard estimates log bytes at the plan's sampling rate, so
	// production must not log more: Workers Logs sample every request unless
	// head_sampling_rate says otherwise.
	if (logSampleRate !== undefined) {
		const observability = isTable(production.observability) ? production.observability : {};
		const off = observability.enabled === false;
		const rate = Number(observability.head_sampling_rate ?? (off ? 0 : 1));
		if (!off && !(rate <= logSampleRate)) {
			throw new Error(`Production Wrangler config must sample logs at most at the plan's rate (head_sampling_rate <= ${logSampleRate})`);
		}
	}
	// A plan with uploads needs its bucket and both origins, or uploads are off.
	if (uploads) {
		if (!tables(production.r2_buckets).some((bucket) => bucket.binding === 'MEDIA')) {
			throw new Error('Production Wrangler config must bind the MEDIA bucket for uploads');
		}
		if (!mediaHostname(production)) throw new Error('Production Wrangler config must set MEDIA_ORIGIN to an https origin for uploads');
		if (typeof vars.PUBLIC_ORIGIN !== 'string' || !/^https:\/\/[a-z0-9.-]+$/.test(vars.PUBLIC_ORIGIN)) {
			throw new Error('Production Wrangler config must set PUBLIC_ORIGIN for upload write URLs');
		}
	}
	// MEDIA_NOSNIFF says the media host's apron_media_nosniff rule is on; a typo would fail every request instead.
	if (vars.MEDIA_NOSNIFF !== undefined && vars.MEDIA_NOSNIFF !== 'true' && vars.MEDIA_NOSNIFF !== 'false') {
		throw new Error('Production Wrangler config must set MEDIA_NOSNIFF to "true" or "false"');
	}
}

/**
 * Throws unless a config's Previews, if it has any, can work, and work
 * apart from production: a custom domain that serves only Previews (their
 * URLs, since workers.dev and preview URLs stay off), and their own copy
 * of the Durable Object binding, which they do not inherit. They never
 * write to production's bucket or dataset, and leave PUBLIC_ORIGIN and
 * MEDIA_ORIGIN empty: each Preview has its own origin, so one fixed origin
 * would send its write_urls elsewhere.
 */
function validatePreviews(production, previews) {
	const domains = customDomains(production).filter((domain) => domain.previews);
	if (!previews && !domains.length) return;
	if (!previews) throw new Error('A custom domain with previews_enabled needs a previews block with the Worker\'s bindings');
	if (domains.length !== 1) throw new Error('Previews need exactly one custom domain with previews_enabled');
	if (domains[0].enabled) throw new Error('The Previews custom domain must serve only Previews (enabled = false)');
	if (!tables(previews.durable_objects?.bindings).some((binding) => binding.name === 'DEMO')) {
		throw new Error('Previews must bind the DEMO Durable Object in [previews.durable_objects]');
	}
	const vars = wranglerVars(previews);
	if (['PUBLIC_ORIGIN', 'MEDIA_ORIGIN'].some((name) => typeof vars[name] === 'string' && vars[name].trim() !== '')) {
		throw new Error('Previews must leave PUBLIC_ORIGIN and MEDIA_ORIGIN empty: each Preview has its own origin');
	}
	const names = (config, list, key) => tables(config[list]).map((entry) => entry[key]).filter((name) => typeof name === 'string');
	for (const [list, key] of [['r2_buckets', 'bucket_name'], ['analytics_engine_datasets', 'dataset']]) {
		if (names(previews, list, key).some((name) => names(production, list, key).includes(name))) throw new Error(`Previews must not share production's ${key}`);
	}
}

/**
 * Throws unless a config's `METRICS_DATASET` var, if it sets one, names the
 * dataset its `METRICS` binding writes: /status reads active users back
 * from that name (src/active-users.ts), which the binding does not give the
 * Worker, so a mismatch would show another dataset's counts.
 */
function validateMetricsDataset(config, label) {
	const named = wranglerVars(config).METRICS_DATASET;
	if (named === undefined) return;
	// What /status would refuse to put in its SQL, leaving the line out silently.
	if (typeof named !== 'string' || !DATASET_PATTERN.test(named)) throw new Error(`The ${label} METRICS_DATASET var (${named}) must be letters, digits and _`);
	const bound = tables(config.analytics_engine_datasets).find((entry) => entry.binding === 'METRICS')?.dataset;
	if (named !== bound) throw new Error(`The ${label} METRICS_DATASET var (${named}) must name the dataset its METRICS binding writes (${bound ?? 'none'})`);
}

/** The host of a Wrangler config's `MEDIA_ORIGIN` var, if it sets an https one. */
export function mediaHostname(source) {
	const origin = wranglerVars(source).MEDIA_ORIGIN;
	return typeof origin === 'string' ? origin.match(/^https:\/\/([a-z0-9.-]+)$/)?.[1] : undefined;
}

/** A Wrangler config's `AUTH_PASSKEY_RP_ID` var, if it sets one, lowercased as the Worker reads it. */
export function relyingPartyId(source) {
	const rpId = wranglerVars(source).AUTH_PASSKEY_RP_ID;
	return typeof rpId === 'string' && /^[A-Za-z0-9.-]+$/.test(rpId) ? rpId.toLowerCase() : undefined;
}

/**
 * The `[vars]` table of a Wrangler config (or of its Previews, from
 * splitPreviews), as the Worker's env gets them: every var, however it is
 * written (basic or literal strings, numbers, tables).
 */
export function wranglerVars(source) {
	const vars = wranglerConfig(source).vars;
	return isTable(vars) ? { ...vars } : {};
}

/**
 * What `loadConfig` reads of a Wrangler config: its vars, and a stand-in for
 * the EMAIL binding where the config has one, which AUTH_EMAIL_FROM needs.
 */
export function workerEnv(source) {
	const email = tables(wranglerConfig(source).send_email).some((binding) => binding.name === 'EMAIL');
	return { ...wranglerVars(source), ...(email ? { EMAIL: {} } : {}) };
}

/** A `true`/`false` Wrangler var in `source`, else `fallback`. */
export function wranglerSwitch(source, name, fallback) {
	const value = wranglerVars(source)[name];
	const text = typeof value === 'string' || typeof value === 'boolean' ? String(value).toLowerCase() : undefined;
	return text === 'true' ? true : text === 'false' ? false : fallback;
}

/**
 * The sign-in pages the Worker serves on `hostname` (src/index.ts,
 * handleSignIn), where the hostname is the RP ID or under it: `passkey`,
 * the passkey page (AUTH_PASSKEY and AUTH_PASSKEY_PAGE, both on by
 * default); `external` with AUTH_EXTERNAL, whatever ways it goes.
 * Undefined for none.
 */
export function signInPages(source, hostname) {
	const rpId = relyingPartyId(source);
	if (!rpId || (hostname !== rpId && !hostname.endsWith(`.${rpId}`))) return undefined;
	const passkeys = wranglerSwitch(source, 'AUTH_PASSKEY', true);
	const passkey = passkeys && wranglerSwitch(source, 'AUTH_PASSKEY_PAGE', passkeys);
	const external = wranglerSwitch(source, 'AUTH_EXTERNAL', false);
	if (!passkey && !external) return undefined;
	return { passkey, external };
}

function main() {
	const check = process.argv[2] === '--check';
	if (process.argv.length > (check ? 3 : 2)) throw new Error('Usage: node scripts/budget.mjs [--check]');
	validateAdmission();
	loadConfig({ NODE_ENV: 'test' });
	const development = readFileSync(new URL('wrangler.toml', root), 'utf8');
	const production = readFileSync(new URL('wrangler.production.toml', root), 'utf8');
	const packageJson = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
	const workflow = readFileSync(new URL('.github/workflows/deploy.yml', root), 'utf8');
	if (ACCOUNT_USAGE_POLICY.monthly && !ACCOUNT_USAGE_POLICY.logEstimate) throw new Error('A plan with monthly allowances needs a logEstimate for the budget guard');
	validateDeploymentConfiguration({
		development, production, packageJson, workflow,
		budgetGuard: Boolean(ACCOUNT_USAGE_POLICY.monthly),
		uploads: Boolean(PLAN.uploads),
		logSampleRate: ACCOUNT_USAGE_POLICY.logEstimate?.sampleRate,
	});
	// Previews are on where a custom domain serves them (validatePreviews).
	const previewDomain = customDomains(production).find((domain) => domain.previews)?.pattern;
	const outputs = [];
	for (const [file, attempts, floodNamespace, prefix, location, live, previews] of [
		['wrangler.toml', '73001', '73003', '73005', '73007', '73009'],
		['wrangler.production.toml', '73002', '73004', '73006', '73008', '73010', previewDomain && { namespaces: { attempts: '73011', prefix: '73013', location: '73014', live: '73015' }, flood: '73012' }],
	]) {
		const source = readFileSync(new URL(file, root), 'utf8');
		const flood = PLAN.edgeStop ? { namespace: floodNamespace, edgeStop: PLAN.edgeStop } : undefined;
		outputs.push([file, replaceBinding(source, renderBinding({ attempts, prefix, location, live }, ADMISSION_BUDGET, flood, previews || undefined))]);
	}
	// Namespace IDs are the account's: no two configs may share one.
	const ids = outputs.flatMap(([, source]) => {
		const { production, previews } = splitPreviews(source);
		return [production, previews ?? {}].flatMap((config) => tables(config.ratelimits).map((limiter) => String(limiter.namespace_id)));
	});
	if (new Set(ids).size !== ids.length) throw new Error('Every rate limiter in every config needs its own namespace ID');
	const { production: main, previews } = splitPreviews(production);
	// Both sets of vars must load as the Worker loads them, or it would fail every request.
	const [{ clientUrl }, previewConfig] = [main, ...(previews ? [previews] : [])].map((part) => loadConfig(workerEnv(part)));
	// The edge redirect covers the Preview hosts with production's target, so the Worker's must match.
	if (previewConfig && previewConfig.clientUrl !== clientUrl) throw new Error('The Previews\' CLIENT_URL must be production\'s: the edge redirect covers their hosts with production\'s');
	const hosts = customDomains(main).filter((domain) => domain.enabled);
	if (hosts.length !== 1) throw new Error('Expected exactly one production custom domain');
	const hostname = hosts[0].pattern;
	const media = PLAN.uploads ? mediaHostname(main) : undefined;
	const liveText = Boolean(PLAN.liveText && PLAN.features.liveText);
	// The Worker answers /.well-known/webauthn only on AUTH_PASSKEY_RP_ID's host, so the
	// rule lets it through only where that is the server's own hostname. A
	// Preview's host is never the domain itself, nor has PUBLIC_ORIGIN for
	// live text (validatePreviews).
	const relatedOrigins = relyingPartyId(main) === hostname;
	// With REMOTE_SELF (ext:remote), owners call this server's mirror webhooks on /remote/wake/.
	const remote = (vars) => Boolean(vars.REMOTE_SELF);
	const previewRules = previewDomain && { hostname: previewDomain, liveText: false, signIn: signInPages(previews, previewDomain), remote: remote(wranglerVars(previews ?? {})) };
	outputs.push(['docs/edge-rules.generated.json', JSON.stringify(renderEdgeRules(hostname, ADMISSION_BUDGET, media, liveText, relatedOrigins, clientUrl, signInPages(main, hostname), previewRules, remote(wranglerVars(main))), null, 2) + '\n']);
	let stale = false;
	for (const [file, expected] of outputs) {
		const path = new URL(file, root);
		let actual;
		try { actual = readFileSync(path, 'utf8'); }
		catch (error) { if (error.code !== 'ENOENT') throw error; }
		if (actual === expected) continue;
		if (check) {
			console.error(`${file} is stale; run npm run budget:generate`);
			stale = true;
		} else {
			writeFileSync(path, expected);
			console.log(`Generated ${file}`);
		}
	}
	if (stale) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
