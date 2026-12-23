#!/usr/bin/env node
// Prints a per-day report of the server's Cloudflare usage: the Durable
// Object's awake time and billed duration (every Durable Object in the
// account: these analytics cannot filter by Worker), peak open sockets and busiest hour
// (GraphQL analytics, exact), its invocations and those that threw (GraphQL
// adaptive analytics, sampled at high volume), and the counters in the
// METRICS Analytics Engine dataset (src/metrics.ts), unsampled, with the
// refusals (src/refusals.ts) in a table of their own. Hours the object was
// awake for half or more are listed, with the slow waits and long-awake
// instances (src/stalls.ts) that say what it was waiting on.
//
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npm run usage:report -- --days 3
//
// The token needs Account Analytics Read. Options: --days N (default 2, at
// most 7: GraphQL serves a week), --dataset NAME (default
// apron_server_metrics). Days are UTC.

import { DATASET_PATTERN } from "../src/active-users.ts";

const args = process.argv.slice(2);
const option = (name, fallback) => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? process.env.ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!account || !token) {
	console.error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Account Analytics Read).");
	process.exit(1);
}
const days = Math.min(7, Math.max(1, Number(option("days", "2")) || 2));
const dataset = option("dataset", "apron_server_metrics");
if (!DATASET_PATTERN.test(dataset)) {
	console.error("--dataset must be letters, digits and _");
	process.exit(1);
}
const api = "https://api.cloudflare.com/client/v4";
const headers = { Authorization: `Bearer ${token}` };
// Whole UTC days, ending with today so far.
const end = new Date();
const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - (days - 1)));

async function graphql(query) {
	const response = await fetch(`${api}/graphql`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ query }) });
	const body = await response.json();
	if (!response.ok || body.errors?.length) throw new Error(`GraphQL: ${JSON.stringify(body.errors ?? response.status)}`);
	const accountData = body.data?.viewer?.accounts?.[0];
	if (!accountData) throw new Error("GraphQL returned no account: check CLOUDFLARE_ACCOUNT_ID, and that the token has Account Analytics Read on it.");
	return accountData;
}

async function analyticsSql(sql) {
	const response = await fetch(`${api}/accounts/${account}/analytics_engine/sql`, { method: "POST", headers, body: sql });
	const text = await response.text();
	if (!response.ok) throw new Error(`Analytics Engine: HTTP ${response.status} ${text.slice(0, 200)}`);
	return JSON.parse(text).data;
}

const durable = await graphql(`{ viewer { accounts(filter: { accountTag: ${JSON.stringify(account)} }) {
	hours: durableObjectsPeriodicGroups(limit: 200, filter: { datetimeHour_geq: ${JSON.stringify(start.toISOString())} }, orderBy: [datetimeHour_ASC]) {
		dimensions { datetimeHour } sum { activeTime duration } max { activeWebsocketConnections }
	}
	invocations: durableObjectsInvocationsAdaptiveGroups(limit: 1000, filter: { date_geq: ${JSON.stringify(start.toISOString().slice(0, 10))} }) {
		dimensions { date status } sum { requests }
	}
} } }`);

const perDay = new Map();
// Hibernation keeps a normal hour to a few minutes awake: half an hour or
// more is traffic or a stall, which the slow and awake tables tell apart.
const awakeHours = [];
const dayOf = (date) => perDay.get(date) ?? perDay.set(date, { awake: 0, gbSeconds: 0, sockets: 0, busiest: 0, requests: 0, threw: 0 }).get(date);
for (const hour of durable.hours) {
	const day = dayOf(hour.dimensions.datetimeHour.slice(0, 10));
	const awake = hour.sum.activeTime / 1e6;
	day.awake += awake;
	day.gbSeconds += hour.sum.duration;
	day.sockets = Math.max(day.sockets, hour.max.activeWebsocketConnections);
	day.busiest = Math.max(day.busiest, awake / 3_600);
	if (awake >= 1_800) awakeHours.push({ hour: hour.dimensions.datetimeHour.slice(0, 13).replace("T", " "), "awake min": Math.round(awake / 60), "peak sockets": hour.max.activeWebsocketConnections });
}
for (const group of durable.invocations) {
	const day = dayOf(group.dimensions.date);
	day.requests += group.sum.requests;
	if (group.dimensions.status === "scriptThrewException") day.threw += group.sum.requests;
}

const percent = (value) => `${Math.round(value * 100)}%`;
console.log("Durable Object, per UTC day (GraphQL analytics; invocations sampled at high volume)\n");
console.table([...perDay].sort(([a], [b]) => a.localeCompare(b)).map(([date, day]) => ({
	day: date,
	"awake s": Math.round(day.awake),
	"awake %": percent(day.awake / 86_400),
	"GB-s": Math.round(day.gbSeconds),
	"busiest hour": percent(day.busiest),
	"peak sockets": day.sockets,
	invocations: Math.round(day.requests),
	threw: day.threw,
})));
console.log("\nHours awake for 30 minutes or more (UTC; every Durable Object in the account)\n");
if (!awakeHours.length) console.log("(none)");
else console.table(awakeHours);

const since = start.toISOString().slice(0, 19).replace("T", " ");
try {
	const rows = await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, blob1 AS event, blob2 AS detail,
		SUM(_sample_interval) AS points, SUM(_sample_interval * double1) AS value
		FROM ${dataset} WHERE timestamp >= toDateTime('${since}') AND blob1 NOT IN ('refusal', 'db_bytes', 'slow', 'awake', 'active', 'sign_in')
		GROUP BY day, event, detail ORDER BY day, event, detail FORMAT JSON`);
	console.log(`\nCounters in ${dataset}, per UTC day (Analytics Engine, unsampled)\n`);
	if (!rows.length) console.log("(none yet)");
	else console.table(rows.map((row) => ({ day: String(row.day).slice(0, 10), event: row.event, detail: row.detail, count: Number(row.points), value: Number(row.value) })));
} catch (error) {
	console.log(`\nCounters in ${dataset}: unavailable (${error.message}). The dataset exists once the server has written to it.`);
}

// The database's size (src/metrics.ts db_bytes), recorded from full alarms
// at most hourly: its largest each day, against the storage watermarks.
try {
	const rows = await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, MAX(double1) AS bytes, COUNT() AS samples
		FROM ${dataset} WHERE timestamp >= toDateTime('${since}') AND blob1 = 'db_bytes'
		GROUP BY day ORDER BY day FORMAT JSON`);
	console.log(`\nDatabase size in ${dataset}, per UTC day (largest of the samples)\n`);
	if (!rows.length) console.log("(none yet)");
	else console.table(rows.map((row) => ({ day: String(row.day).slice(0, 10), "MB": Math.round(Number(row.bytes) / 1e5) / 10, samples: Number(row.samples) })));
} catch (error) {
	console.log(`\nDatabase size in ${dataset}: unavailable (${error.message}).`);
}

// What took 5 seconds or more (src/stalls.ts): one point holds a minute's
// repeats, so the count is the sum of double1; double2 is the worst and
// double3 the total milliseconds.
try {
	const rows = await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, blob2 AS kind, blob3 AS detail,
		SUM(_sample_interval * double1) AS slow_count, MAX(double2) AS worst, SUM(_sample_interval * double3) AS total
		FROM ${dataset} WHERE timestamp >= toDateTime('${since}') AND blob1 = 'slow'
		GROUP BY day, kind, detail ORDER BY day, total DESC FORMAT JSON`);
	console.log(`\nSlow waits in ${dataset}, per UTC day (5 s or more: handlers, the change queue, R2, pushes, analytics, the storage flush)\n`);
	if (!rows.length) console.log("(none)");
	else console.table(rows.map((row) => ({ day: String(row.day).slice(0, 10), kind: row.kind, detail: row.detail, count: Number(row.slow_count), "worst s": Math.round(Number(row.worst) / 1_000), "average s": Math.round(Number(row.total) / Number(row.slow_count) / 1_000) })));
} catch (error) {
	console.log(`\nSlow waits in ${dataset}: unavailable (${error.message}).`);
}

// Instances that stayed in memory 3 minutes or more (src/stalls.ts), then
// at most four points an hour each: their age, the events they handled since
// the last report, open sockets, and what was in flight.
try {
	const rows = await analyticsSql(`SELECT timestamp, blob2 AS pending, double1 AS age, double2 AS events, double3 AS sockets
		FROM ${dataset} WHERE timestamp >= toDateTime('${since}') AND blob1 = 'awake'
		ORDER BY timestamp DESC LIMIT 48 FORMAT JSON`);
	console.log(`\nLong-awake instances in ${dataset} (latest 48; few events with something in flight is a stall, many is traffic)\n`);
	if (!rows.length) console.log("(none)");
	else console.table(rows.reverse().map((row) => ({ at: String(row.timestamp).slice(0, 16), "age min": Number(row.age), events: Number(row.events), sockets: Number(row.sockets), "in flight": row.pending })));
} catch (error) {
	console.log(`\nLong-awake instances in ${dataset}: unavailable (${error.message}).`);
}

// Active users (src/metrics.ts active): distinct users a UTC day, and over
// the last 7 and 30 days, who read (signed in or sent any frame) or wrote (a
// new message), by tier. A guest counts by a keyed hash of its address key,
// since its id is new each sign-in: guests behind one address count once.
// The read and write totals add the tiers, so a guest who signs in on the
// same connection counts in both. Distinct counts ignore _sample_interval:
// the dataset is not sampled at this volume.
try {
	const tiers = ["registered", "guest", "bot"];
	const pivot = (rows, keyOf) => {
		const table = new Map();
		for (const row of rows) {
			const key = keyOf(row);
			const entry = table.get(key) ?? table.set(key, { read: 0, write: 0, ...Object.fromEntries(tiers.flatMap((tier) => [[`read ${tier}`, 0], [`write ${tier}`, 0]])) }).get(key);
			const users = Number(row.users);
			entry[row.bucket] += users;
			entry[`${row.bucket} ${row.tier}`] = users;
		}
		return table;
	};
	const daily = await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, blob2 AS bucket, blob3 AS tier, COUNT(DISTINCT blob4) AS users
		FROM ${dataset} WHERE timestamp >= toDateTime('${since}') AND blob1 = 'active'
		GROUP BY day, bucket, tier ORDER BY day FORMAT JSON`);
	const windows = [];
	for (const span of [7, 30]) {
		const from = new Date(end.getTime() - span * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
		const rows = await analyticsSql(`SELECT blob2 AS bucket, blob3 AS tier, COUNT(DISTINCT blob4) AS users
			FROM ${dataset} WHERE timestamp >= toDateTime('${from}') AND blob1 = 'active'
			GROUP BY bucket, tier FORMAT JSON`);
		windows.push([`last ${span} days`, pivot(rows, () => "all").get("all")]);
	}
	console.log(`\nActive users in ${dataset} (distinct; read = signed in or sent a frame, write = posted a message)\n`);
	if (!daily.length && windows.every(([, row]) => !row)) console.log("(none yet)");
	else console.table([
		...[...pivot(daily, (row) => String(row.day).slice(0, 10))].map(([day, row]) => ({ when: day, ...row })),
		...windows.filter(([, row]) => row).map(([when, row]) => ({ when, ...row })),
	]);
} catch (error) {
	console.log(`\nActive users in ${dataset}: unavailable (${error.message}).`);
}

// Sign-ins by method (src/metrics.ts sign_in), over the report's days: new
// accounts, logins to one that existed, and sign-ins added to an account.
try {
	const rows = await analyticsSql(`SELECT blob2 AS method, blob3 AS outcome, SUM(_sample_interval) AS times, COUNT(DISTINCT blob4) AS users
		FROM ${dataset} WHERE timestamp >= toDateTime('${since}') AND blob1 = 'sign_in'
		GROUP BY method, outcome ORDER BY method FORMAT JSON`);
	const columns = { new: "new accounts", login: "logins", add: "added to an account" };
	const table = new Map();
	for (const row of rows) {
		const entry = table.get(row.method) ?? table.set(row.method, { method: row.method, "new accounts": 0, logins: 0, "users logging in": 0, "added to an account": 0 }).get(row.method);
		entry[columns[row.outcome] ?? row.outcome] = Number(row.times);
		if (row.outcome === "login") entry["users logging in"] = Number(row.users);
	}
	console.log(`\nSign-ins by method in ${dataset}, over the report's days (kept sessions and tokens that reconnect are not logins)\n`);
	if (!table.size) console.log("(none yet)");
	else console.table([...table.values()]);
} catch (error) {
	console.log(`\nSign-ins by method in ${dataset}: unavailable (${error.message}).`);
}

// Refusals (src/refusals.ts): one point holds many repeats, so the count is
// the sum of double1. Those the entry Worker answers by itself (attempt
// limits, a full or paused server it already knows of) are not counted.
try {
	const rows = await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, blob2 AS kind, blob3 AS reason, blob4 AS detail,
		SUM(_sample_interval * double1) AS refusals
		FROM ${dataset} WHERE timestamp >= toDateTime('${since}') AND blob1 = 'refusal'
		GROUP BY day, kind, reason, detail ORDER BY day, refusals DESC FORMAT JSON`);
	console.log(`\nRefusals in ${dataset}, per UTC day (errors, policy closes, and the object's HTTP refusals)\n`);
	if (!rows.length) console.log("(none yet)");
	else console.table(rows.map((row) => ({ day: String(row.day).slice(0, 10), kind: row.kind, reason: row.reason, detail: row.detail, refusals: Number(row.refusals) })));
} catch (error) {
	console.log(`\nRefusals in ${dataset}: unavailable (${error.message}).`);
}
