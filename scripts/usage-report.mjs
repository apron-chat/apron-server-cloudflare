#!/usr/bin/env node
// Prints a per-day report of the server's Cloudflare usage: the Durable
// Object's awake time and billed duration (every Durable Object in the
// account: these analytics cannot filter by Worker), peak open sockets and busiest hour
// (GraphQL analytics, exact), its invocations and those that threw (GraphQL
// adaptive analytics, sampled at high volume), and the counters in the
// METRICS Analytics Engine dataset (src/metrics.ts), unsampled, with the
// active users, sign-ins by method, emails, refused uploads and refusals (src/refusals.ts) in
// tables of their own. Hours the object was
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

const sqlTime = (date) => date.toISOString().slice(0, 19).replace("T", " ");
const since = sqlTime(start);
const day = (row) => String(row.day).slice(0, 10);
/** The rows of the dataset for `events`, from `from`. */
const points = (events, from = since) => `FROM ${dataset} WHERE timestamp >= toDateTime('${from}') AND blob1 IN (${events.map((event) => `'${event}'`).join(", ")})`;

const TIERS = ["registered", "guest", "bot"];
/** Active users' rows (bucket, tier, users) as one table row per key: the read and write totals, then each by tier. */
function activeRows(rows, keyOf) {
	const table = new Map();
	for (const row of rows) {
		const when = keyOf(row);
		const entry = table.get(when) ?? table.set(when, { when, read: 0, write: 0, ...Object.fromEntries(TIERS.flatMap((tier) => [[`read ${tier}`, 0], [`write ${tier}`, 0]])) }).get(when);
		const users = Number(row.users);
		entry[row.bucket] += users;
		entry[`${row.bucket} ${row.tier}`] = users;
	}
	return [...table.values()];
}

/**
 * The events (src/metrics.ts) with a table of their own: what it is called,
 * and its rows. Every other event is counted in the table before them, by
 * its first detail, so a new metric shows up there until it has one here.
 */
const sections = [{
	// Recorded from full alarms at most hourly: the largest each day,
	// against the storage watermarks.
	events: ["db_bytes"], title: "Database size", note: ", per UTC day (largest of the samples)",
	rows: async (from) => (await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, MAX(double1) AS bytes, COUNT() AS samples
		${from} GROUP BY day ORDER BY day FORMAT JSON`))
		.map((row) => ({ day: day(row), "MB": Math.round(Number(row.bytes) / 1e5) / 10, samples: Number(row.samples) })),
}, {
	// src/stalls.ts: one point holds a minute's repeats, so the count is the
	// sum of double1; double2 is the worst and double3 the total milliseconds.
	events: ["slow"], title: "Slow waits", note: ", per UTC day (5 s or more: handlers, the change queue, R2, pushes, analytics, the storage flush)",
	rows: async (from) => (await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, blob2 AS kind, blob3 AS detail,
		SUM(_sample_interval * double1) AS slow_count, MAX(double2) AS worst, SUM(_sample_interval * double3) AS total
		${from} GROUP BY day, kind, detail ORDER BY day, total DESC FORMAT JSON`))
		.map((row) => ({ day: day(row), kind: row.kind, detail: row.detail, count: Number(row.slow_count), "worst s": Math.round(Number(row.worst) / 1_000), "average s": Math.round(Number(row.total) / Number(row.slow_count) / 1_000) })),
}, {
	// src/stalls.ts, from 3 minutes in memory, then at most four points an
	// hour: age, events handled since the last report, open sockets, and what
	// was in flight.
	events: ["awake"], title: "Long-awake instances", note: " (latest 48; few events with something in flight is a stall, many is traffic)",
	rows: async (from) => (await analyticsSql(`SELECT timestamp, blob2 AS pending, double1 AS age, double2 AS events, double3 AS sockets
		${from} ORDER BY timestamp DESC LIMIT 48 FORMAT JSON`))
		.reverse().map((row) => ({ at: String(row.timestamp).slice(0, 16), "age min": Number(row.age), events: Number(row.events), sockets: Number(row.sockets), "in flight": row.pending })),
}, {
	// Distinct users a UTC day, and over the last 7 and 30 days, by tier. A
	// guest counts by a keyed hash of its address key, since its id is new
	// each sign-in: guests behind one address count once. The read and write
	// totals add the tiers, so a guest who signs in on the same connection
	// counts in both. Distinct counts ignore _sample_interval: the dataset is
	// not sampled at this volume.
	events: ["active"], title: "Active users", note: " (distinct; read = signed in or sent a frame, write = posted a message)",
	rows: async (from) => {
		const table = activeRows(await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, blob2 AS bucket, blob3 AS tier, COUNT(DISTINCT blob4) AS users
			${from} GROUP BY day, bucket, tier ORDER BY day FORMAT JSON`), day);
		for (const span of [7, 30]) {
			table.push(...activeRows(await analyticsSql(`SELECT blob2 AS bucket, blob3 AS tier, COUNT(DISTINCT blob4) AS users
				${points(["active"], sqlTime(new Date(end.getTime() - span * 86_400_000)))} GROUP BY bucket, tier FORMAT JSON`), () => `last ${span} days`));
		}
		return table;
	},
}, {
	events: ["sign_in"], title: "Sign-ins by method", note: ", over the report's days (kept sessions and tokens that reconnect are not logins)",
	rows: async (from) => {
		const columns = { new: "new accounts", login: "logins", add: "added to an account" };
		const table = new Map();
		for (const row of await analyticsSql(`SELECT blob2 AS method, blob3 AS outcome, SUM(_sample_interval) AS times
			${from} GROUP BY method, outcome ORDER BY method FORMAT JSON`)) {
			const entry = table.get(row.method) ?? table.set(row.method, { method: row.method, "new accounts": 0, logins: 0, "added to an account": 0 }).get(row.method);
			entry[columns[row.outcome] ?? row.outcome] = Number(row.times);
		}
		return [...table.values()];
	},
}, {
	events: ["email", "email_failed"], title: "Emails", note: ", per UTC day (sent, or the mail service's error code)",
	rows: async (from) => (await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, blob1 AS event, blob2 AS kind, blob3 AS reason, SUM(_sample_interval) AS emails
		${from} GROUP BY day, event, kind, reason ORDER BY day, kind, event FORMAT JSON`))
		.map((row) => ({ day: day(row), kind: row.kind, outcome: row.event === "email" ? "sent" : row.reason, emails: Number(row.emails) })),
}, {
	// By the declared type, before the body is read, or by the contents.
	events: ["upload_refused"], title: "Uploads refused", note: ", per UTC day (415: a type the server does not keep, as declared or by its contents)",
	rows: async (from) => (await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, blob2 AS why, blob3 AS declared, SUM(_sample_interval) AS refused
		${from} GROUP BY day, why, declared ORDER BY day, refused DESC FORMAT JSON`))
		.map((row) => ({ day: day(row), "refused by": row.why, "declared type": row.declared, count: Number(row.refused) })),
}, {
	// src/refusals.ts: one point holds many repeats, so the count is the sum
	// of double1. Those the entry Worker answers by itself (attempt limits, a
	// full or paused server it already knows of) are not counted.
	events: ["refusal"], title: "Refusals", note: ", per UTC day (errors, policy closes, and the object's HTTP refusals)",
	rows: async (from) => (await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, blob2 AS kind, blob3 AS reason, blob4 AS detail,
		SUM(_sample_interval * double1) AS refusals
		${from} GROUP BY day, kind, reason, detail ORDER BY day, refusals DESC FORMAT JSON`))
		.map((row) => ({ day: day(row), kind: row.kind, reason: row.reason, detail: row.detail, refusals: Number(row.refusals) })),
}];

async function printSection(title, note, read) {
	try {
		const rows = await read();
		console.log(`\n${title} in ${dataset}${note}\n`);
		if (!rows.length) console.log("(none)");
		else console.table(rows);
	} catch (error) {
		console.log(`\n${title} in ${dataset}: unavailable (${error.message}). The dataset exists once the server has written to it.`);
	}
}

await printSection("Counters", ", per UTC day (Analytics Engine, unsampled)", async () => (await analyticsSql(`SELECT toStartOfDay(timestamp) AS day, blob1 AS event, blob2 AS detail,
	SUM(_sample_interval) AS points, SUM(_sample_interval * double1) AS value
	FROM ${dataset} WHERE timestamp >= toDateTime('${since}') AND blob1 NOT IN (${sections.flatMap(({ events }) => events).map((event) => `'${event}'`).join(", ")})
	GROUP BY day, event, detail ORDER BY day, event, detail FORMAT JSON`))
	.map((row) => ({ day: day(row), event: row.event, detail: row.detail, count: Number(row.points), value: Number(row.value) })));
for (const { events, title, note, rows } of sections) await printSection(title, note, () => rows(points(events)));
