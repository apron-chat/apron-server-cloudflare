/*
 * Sign in with Bluesky, or any AT Protocol account, for the `/oauth/authorize`
 * page: this server is an AT Protocol OAuth client
 * (https://atproto.com/specs/oauth) that asks only for the `atproto` scope,
 * which proves who the account is and grants nothing else. A handle resolves
 * to its DID, the DID to its PDS, and the PDS to its authorization server;
 * the server pushes its request there (PAR) with PKCE and a DPoP key of its
 * own, and redeems the code at the callback for the account's DID (`sub`),
 * which must be the one the handle resolved to. The access token is never
 * used, and nothing is kept past the sign-in. A new account's name may
 * start as the account's public display name (profileDisplayName), and an
 * account without an avatar may take its public profile picture
 * (profileAvatar), both read without the token. Pure helpers and bounded
 * requests only: what is kept, and when, is the Durable Object's (index.ts,
 * "Sign-in pages").
 */
import { boundedBytes, boundedText, DISALLOWED_TLDS, publicHttpsUrl as httpsUrl, type Fetcher } from "./outbound";

export type { Fetcher };

/**
 * The page paths, on the server's origin. The client metadata is at the
 * conventional path, so that Bluesky's authorization page names this client
 * by its host alone (`server.apron.chat`) rather than by its whole URL.
 */
export const BLUESKY_CLIENT_METADATA_PATH = "/oauth-client-metadata.json";
export const BLUESKY_CALLBACK_PATH = "/oauth/bluesky/callback";
/** How long the person has at their authorization server, from the begin. */
export const BLUESKY_FLOW_TTL_MS = 15 * 60_000;

/** How long one request to another host may take. */
const FETCH_TIMEOUT_MS = 5_000;
/** The most of any answer read: DID documents and metadata are small. */
const MAX_RESPONSE_BYTES = 64 * 1024;
/** Where handles' DNS records are read (DNS over HTTPS, JSON). */
const DNS_OVER_HTTPS = "https://cloudflare-dns.com/dns-query";
/** Where `did:plc` documents are read. */
const PLC_DIRECTORY = "https://plc.directory";
/**
 * Where Bluesky's CDN serves the images its AppView has seen, re-encoded:
 * `avatar` at most 1000 pixels a side, `avatar_thumbnail` 128.
 */
const BLUESKY_CDN = "https://cdn.bsky.app/img";
/** A blob's CID as a URL path segment takes it: CIDv1 in base32, or a legacy CIDv0. */
const CID_PATTERN = /^(b[a-z2-7]{20,120}|Qm[1-9A-HJ-NP-Za-km-z]{44})$/;

/** A handle as the AT Protocol allows one (a domain name), lowercase, without `@`. */
const HANDLE_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const PLC_PATTERN = /^did:plc:[a-z2-7]{24}$/;
const WEB_PATTERN = /^did:web:[a-z0-9.-]{1,253}$/;

export class BlueskyError extends Error {}

/** What a begin found, and needs again at the callback. */
export interface BlueskyAccount {
	did: string;
	/** The handle, verified both ways (it names the DID, and the DID names it), when it was. */
	handle?: string;
	/** The account's PDS, where its public records are read. */
	pds: string;
	issuer: string;
	authorizationEndpoint: string;
	tokenEndpoint: string;
	parEndpoint: string;
}

/** `value` as a handle (`@` and case dropped) or a DID, or undefined. */
export function parseAccountInput(value: unknown): { handle: string } | { did: string } | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim().replace(/^@/, "").toLowerCase();
	if (PLC_PATTERN.test(text) || WEB_PATTERN.test(text)) return { did: text };
	if (!HANDLE_PATTERN.test(text) || DISALLOWED_TLDS.has(text.slice(text.lastIndexOf(".") + 1))) return undefined;
	return { handle: text };
}

/** Whether `value` is a DID this client signs in with. */
export function isAccountDid(value: unknown): value is string {
	return typeof value === "string" && (PLC_PATTERN.test(value) || WEB_PATTERN.test(value));
}

/**
 * This client's metadata document (atproto.com/specs/oauth, client
 * metadata), served at its `client_id`: a public web client that asks for
 * `atproto` alone.
 */
export function blueskyClientMetadata(origin: string, title: string): Record<string, unknown> {
	return {
		client_id: `${origin}${BLUESKY_CLIENT_METADATA_PATH}`,
		client_name: title,
		client_uri: origin,
		redirect_uris: [`${origin}${BLUESKY_CALLBACK_PATH}`],
		scope: "atproto",
		grant_types: ["authorization_code"],
		response_types: ["code"],
		token_endpoint_auth_method: "none",
		application_type: "web",
		dpop_bound_access_tokens: true,
	};
}

/**
 * This server's client identity at an account's authorization server, by
 * the page's origin: on `https`, the metadata document served at its
 * `client_id`, with the callback on the same origin; on `http://localhost`
 * (`wrangler dev`), AT Protocol's loopback client for development, whose
 * `client_id` is `http://localhost` with its redirect and scope in the query
 * and whose callback must be on `127.0.0.1` (the Worker sends it back to
 * `localhost`). Undefined anywhere else.
 */
export function blueskyClient(origin: string): { clientId: string; redirectUri: string } | undefined {
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return undefined;
	}
	if (url.origin !== origin) return undefined;
	if (url.protocol === "https:") return { clientId: `${origin}${BLUESKY_CLIENT_METADATA_PATH}`, redirectUri: `${origin}${BLUESKY_CALLBACK_PATH}` };
	if (url.protocol !== "http:" || url.hostname !== "localhost") return undefined;
	const redirectUri = `http://${LOOPBACK_CALLBACK_HOST}${url.port ? `:${url.port}` : ""}${BLUESKY_CALLBACK_PATH}`;
	return { clientId: `http://localhost?${new URLSearchParams({ redirect_uri: redirectUri, scope: "atproto" })}`, redirectUri };
}

/** Where a loopback client's callback lands (atproto.com/specs/oauth: not `localhost`). */
export const LOOPBACK_CALLBACK_HOST = "127.0.0.1";

/**
 * Resolves what the person typed to an account and its authorization
 * server: a handle to its DID (DNS, then HTTPS), the DID to its document and
 * PDS, the PDS to its authorization server, and that server's metadata.
 */
export async function resolveAccount(input: { handle: string } | { did: string }, fetcher: Fetcher): Promise<BlueskyAccount> {
	const did = "did" in input ? input.did : await resolveHandle(input.handle, fetcher);
	const document = await resolveDid(did, fetcher);
	const handle = "handle" in input ? input.handle : document.handle && await resolveHandle(document.handle, fetcher).then((found) => found === did ? document.handle : undefined, () => undefined);
	if ("handle" in input && document.handle !== input.handle) throw new BlueskyError("That handle's account doesn't name the handle back");
	const resource = await json(fetcher, `${document.pds}/.well-known/oauth-protected-resource`);
	const servers = resource.authorization_servers;
	const issuer = Array.isArray(servers) && typeof servers[0] === "string" ? httpsOrigin(servers[0]) : undefined;
	if (!issuer) throw new BlueskyError("That account's server doesn't name its sign-in server");
	const metadata = await json(fetcher, `${issuer}/.well-known/oauth-authorization-server`);
	if (metadata.issuer !== issuer) throw new BlueskyError("That account's sign-in server describes another server");
	const authorizationEndpoint = httpsUrl(metadata.authorization_endpoint);
	const tokenEndpoint = httpsUrl(metadata.token_endpoint);
	const parEndpoint = httpsUrl(metadata.pushed_authorization_request_endpoint);
	const algs = metadata.dpop_signing_alg_values_supported;
	if (!authorizationEndpoint || !tokenEndpoint || !parEndpoint || !Array.isArray(algs) || !algs.includes("ES256")) {
		throw new BlueskyError("That account's sign-in server doesn't support this kind of sign-in");
	}
	return { did, ...(handle ? { handle } : {}), pds: document.pds, issuer, authorizationEndpoint, tokenEndpoint, parEndpoint };
}

/** The DID a handle names: its `_atproto` DNS record, else `https://<handle>/.well-known/atproto-did`. */
export async function resolveHandle(handle: string, fetcher: Fetcher): Promise<string> {
	const dns = new URL(DNS_OVER_HTTPS);
	dns.searchParams.set("name", `_atproto.${handle}`);
	dns.searchParams.set("type", "TXT");
	const found = new Set<string>();
	try {
		const answer = await json(fetcher, dns.href, { Accept: "application/dns-json" });
		for (const record of Array.isArray(answer.Answer) ? answer.Answer : []) {
			const data = typeof record?.data === "string" ? record.data.replace(/^"|"$/g, "") : "";
			if (data.startsWith("did=")) found.add(data.slice(4));
		}
	} catch { /* then HTTPS */ }
	if (found.size === 1) {
		const [did] = found;
		if (isAccountDid(did)) return did;
	}
	if (found.size > 1) throw new BlueskyError("That handle names more than one account");
	const text = (await text_(fetcher, `https://${handle}/.well-known/atproto-did`)).trim();
	if (!isAccountDid(text)) throw new BlueskyError("No account has that handle");
	return text;
}

/** A DID's document: its PDS, and the handle it names, if any. */
async function resolveDid(did: string, fetcher: Fetcher): Promise<{ pds: string; handle?: string }> {
	const url = did.startsWith("did:plc:") ? `${PLC_DIRECTORY}/${did}` : `https://${did.slice("did:web:".length)}/.well-known/did.json`;
	const document = await json(fetcher, url);
	if (document.id !== did) throw new BlueskyError("That account's identity document is for another account");
	const services = Array.isArray(document.service) ? document.service : [];
	const pdsEntry = services.find((service: Record<string, unknown>) =>
		(service?.id === "#atproto_pds" || service?.id === `${did}#atproto_pds`) && service?.type === "AtprotoPersonalDataServer");
	const pds = httpsOrigin(pdsEntry?.serviceEndpoint);
	if (!pds) throw new BlueskyError("That account has no server");
	const aka = Array.isArray(document.alsoKnownAs) ? document.alsoKnownAs : [];
	const named = aka.find((entry: unknown) => typeof entry === "string" && entry.startsWith("at://"));
	const handle = typeof named === "string" ? parseAccountInput(named.slice(5)) : undefined;
	return { pds, ...(handle && "handle" in handle ? { handle: handle.handle } : {}) };
}

/**
 * An account's public profile picture (the `avatar` of its
 * `app.bsky.actor.profile` record) as at most `maxBytes` that `usable`
 * takes, or undefined where it has none or none fits. The record says the
 * original's size: the original, from the account's PDS, where it fits;
 * else Bluesky's CDN's smaller copies, largest first. Each read is bounded
 * as the sign-in's are; a failure of one tries the next.
 */
export async function profileAvatar(fetcher: Fetcher, did: string, maxBytes: number, usable: (bytes: Uint8Array) => boolean): Promise<Uint8Array | undefined> {
	const { pds, value } = await profileRecord(fetcher, did);
	const avatar = value.avatar;
	// A blob ref (`ref.$link`), or the legacy shape (`cid`).
	const cid = avatar?.ref?.$link ?? avatar?.cid;
	if (typeof cid !== "string" || !CID_PATTERN.test(cid)) return undefined;
	const candidates = [
		...(typeof avatar.size === "number" && avatar.size > 0 && avatar.size <= maxBytes ? [`${pds}/xrpc/com.atproto.sync.getBlob?${new URLSearchParams({ did, cid })}`] : []),
		`${BLUESKY_CDN}/avatar/plain/${did}/${cid}@jpeg`,
		`${BLUESKY_CDN}/avatar_thumbnail/plain/${did}/${cid}@jpeg`,
	];
	for (const url of candidates) {
		const bytes = await request(fetcher, url, {}, async (response) => {
			if (response.ok) return await boundedBytes(response, maxBytes);
			await response.body?.cancel().catch(() => {});
			return undefined;
		}).catch(() => undefined);
		if (bytes?.byteLength && usable(bytes)) return bytes;
	}
	return undefined;
}

/** An account's public display name (its `app.bsky.actor.profile` record's `displayName`), untrimmed, or undefined. */
export async function profileDisplayName(fetcher: Fetcher, did: string, pds?: string): Promise<string | undefined> {
	const { value } = await profileRecord(fetcher, did, pds);
	return typeof value.displayName === "string" ? value.displayName : undefined;
}

/** An account's `app.bsky.actor.profile` record, from its PDS (found from the DID where not given), and that PDS. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function profileRecord(fetcher: Fetcher, did: string, known?: string): Promise<{ pds: string; value: Record<string, any> }> {
	if (!isAccountDid(did)) throw new BlueskyError("That isn't an account");
	const pds = (known && httpsOrigin(known)) || (await resolveDid(did, fetcher)).pds;
	const record = await json(fetcher, `${pds}/xrpc/com.atproto.repo.getRecord?${new URLSearchParams({ repo: did, collection: "app.bsky.actor.profile", rkey: "self" })}`);
	const value: unknown = record.value;
	return { pds, value: value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {} };
}

/** A DPoP key pair (ES256), the private key as a JWK to keep until the callback. */
export async function newDpopKey(): Promise<JsonWebKey> {
	const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
	return await crypto.subtle.exportKey("jwk", pair.privateKey) as JsonWebKey;
}

/** A DPoP proof (RFC 9449) for a request to `url` with `method`, with the server's nonce once it gave one. */
export async function dpopProof(privateJwk: JsonWebKey, method: string, url: string, nonce?: string): Promise<string> {
	const key = await crypto.subtle.importKey("jwk", privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
	const { kty, crv, x, y } = privateJwk;
	const target = new URL(url);
	const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } };
	const payload = {
		jti: base64Url(crypto.getRandomValues(new Uint8Array(16))), htm: method, htu: `${target.origin}${target.pathname}`,
		iat: Math.floor(Date.now() / 1000), ...(nonce ? { nonce } : {}),
	};
	const input = `${base64Url(new TextEncoder().encode(JSON.stringify(header)))}.${base64Url(new TextEncoder().encode(JSON.stringify(payload)))}`;
	const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(input)));
	return `${input}.${base64Url(signature)}`;
}

/**
 * A form `POST` with a DPoP proof, sent again once with the nonce the
 * server asks for (`use_dpop_nonce`). The JSON answer, its status, and the
 * latest nonce.
 */
async function dpopPost(fetcher: Fetcher, url: string, form: Record<string, string>, key: JsonWebKey, nonce?: string): Promise<{ status: number; body: Record<string, unknown>; nonce?: string }> {
	let current = nonce;
	for (let attempt = 0; attempt < 2; attempt++) {
		const response = await bounded(fetcher, url, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", DPoP: await dpopProof(key, "POST", url, current) },
			body: new URLSearchParams(form).toString(),
		});
		const next = response.headers.get("DPoP-Nonce") ?? current;
		const text = response.text;
		let body: Record<string, unknown> = {};
		try {
			const parsed: unknown = text ? JSON.parse(text) : {};
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
		} catch { /* not JSON */ }
		if ((response.status === 400 || response.status === 401) && body.error === "use_dpop_nonce" && next && next !== current && attempt === 0) {
			current = next;
			continue;
		}
		return { status: response.status, body, ...(next ? { nonce: next } : {}) };
	}
	throw new BlueskyError("That account's sign-in server didn't take the request");
}

/**
 * Pushes the authorization request (PAR) for `account`, with the person's
 * handle as `login_hint`: the URL to send them to, and the nonce to use at
 * the token endpoint.
 */
export async function pushAuthorization(fetcher: Fetcher, account: BlueskyAccount, request: {
	clientId: string; redirectUri: string; state: string; codeChallenge: string; loginHint: string; key: JsonWebKey;
}): Promise<{ url: string; nonce?: string }> {
	const pushed = await dpopPost(fetcher, account.parEndpoint, {
		client_id: request.clientId, response_type: "code", redirect_uri: request.redirectUri, scope: "atproto",
		state: request.state, code_challenge: request.codeChallenge, code_challenge_method: "S256", login_hint: request.loginHint,
	}, request.key);
	const requestUri = pushed.body.request_uri;
	if (pushed.status !== 201 && pushed.status !== 200 || typeof requestUri !== "string" || requestUri.length > 2_048) {
		throw new BlueskyError("That account's sign-in server didn't take the request");
	}
	const url = new URL(account.authorizationEndpoint);
	url.searchParams.set("client_id", request.clientId);
	url.searchParams.set("request_uri", requestUri);
	return { url: url.href, ...(pushed.nonce ? { nonce: pushed.nonce } : {}) };
}

/** Redeems the code at the account's token endpoint: the DID it signed in as (`sub`). */
export async function redeemAuthorization(fetcher: Fetcher, flow: {
	tokenEndpoint: string; clientId: string; redirectUri: string; code: string; codeVerifier: string; key: JsonWebKey; nonce?: string;
}): Promise<string> {
	const answer = await dpopPost(fetcher, flow.tokenEndpoint, {
		grant_type: "authorization_code", code: flow.code, redirect_uri: flow.redirectUri, code_verifier: flow.codeVerifier, client_id: flow.clientId,
	}, flow.key, flow.nonce);
	const scope = typeof answer.body.scope === "string" ? answer.body.scope.split(" ") : [];
	if (answer.status !== 200 || !isAccountDid(answer.body.sub) || !scope.includes("atproto")) throw new BlueskyError("That account's sign-in server didn't confirm the sign-in");
	return answer.body.sub;
}

/** `value` as an `https` URL's origin, without a path, or undefined. */
function httpsOrigin(value: unknown): string | undefined {
	const url = httpsUrl(value);
	if (!url) return undefined;
	const parsed = new URL(url);
	return parsed.pathname === "/" && !parsed.search ? parsed.origin : undefined;
}

/**
 * A request to another host: `https` only, no redirects, its answer read
 * whole (at most `MAX_RESPONSE_BYTES`, else `text` is undefined) within
 * `FETCH_TIMEOUT_MS`, the body's bytes included, so a host that answers
 * slowly can't hold the sign-in open.
 */
async function bounded(fetcher: Fetcher, url: string, init: RequestInit = {}): Promise<{ status: number; ok: boolean; headers: Headers; text: string | undefined }> {
	// An error's body too: a token endpoint's says what it wants (`use_dpop_nonce`).
	return await request(fetcher, url, init, async (response) => ({ status: response.status, ok: response.ok, headers: response.headers, text: await boundedText(response, MAX_RESPONSE_BYTES) }));
}

/** A request as `bounded` makes one, its answer as `read` takes it, within the same time. */
async function request<T>(fetcher: Fetcher, url: string, init: RequestInit, read: (response: Response) => Promise<T>): Promise<T> {
	if (!httpsUrl(url)) throw new BlueskyError("That account's server isn't on a public https address");
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(), FETCH_TIMEOUT_MS);
	try {
		return await read(await fetcher(url, { ...init, redirect: "manual", signal: deadline.signal }));
	} catch {
		throw new BlueskyError("Couldn't reach that account's server");
	} finally {
		clearTimeout(timer);
	}
}

async function text_(fetcher: Fetcher, url: string, headers: Record<string, string> = {}): Promise<string> {
	const response = await bounded(fetcher, url, { headers });
	if (!response.ok) throw new BlueskyError("Couldn't find that account");
	if (response.text === undefined) throw new BlueskyError("That account's server answered with too much");
	return response.text;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function json(fetcher: Fetcher, url: string, headers: Record<string, string> = { Accept: "application/json" }): Promise<Record<string, any>> {
	const text = await text_(fetcher, url, headers);
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
	} catch { /* below */ }
	throw new BlueskyError("That account's server answered with something else");
}

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
