/**
 * Exact operational counters in Workers Analytics Engine (the `METRICS`
 * dataset binding), beside the sampled Workers Logs: a data point is never
 * sampled away by `head_sampling_rate`, and one SQL query counts them
 * (`npm run usage:report`). Each point is `blob1` the event, `blob2`
 * onward its details, and `double1` its value (1 for a plain count; an
 * event with more than one value has them in `double2` onward), with
 * the event as its index. Writing is fire-and-forget: it neither awaits nor
 * throws, and without the binding nothing is written.
 */
export type MetricEvent =
	/** A stale connection closed (closeStale): `pinged` or `unpinged`, and its origin (`none` without one). */
	| "stale_close"
	/** A client hung up during its upgrade, and the connection the object had accepted for it was closed (closeAbandoned). */
	| "upgrade_abandoned"
	/** An alarm ran: `light` (status changes only) or `full`. */
	| "alarm"
	/** Pushes delivered: `sent`, `failed` or `gone`, valued by count. */
	| "push"
	/** A webhook request (§4.9.4): `verify`, `call` or `errors` (what a call's answer got wrong), and the HTTP status (`0` when nothing answered). */
	| "webhook"
	/** Storage accounting overran (`overrun`, observed), closed on a storage failure (`uncertain`), or reopened (`recovered`); with what happened where known. */
	| "accounting"
	/** An admin alert posted (notifyAdmins): `pushed` or `not_pushed`, valued by admins mentioned. */
	| "admins_notified"
	/** The edge stop turned on (`guard` or `flood`, and what was reached) or off (`lifted`). */
	| "edge_stop"
	/** The server changed tier (Store tiers, ApronDemoServer.evaluateTier): the new tier and the one before. */
	| "tier"
	/** A user tripped a long refusal (ApronDemoServer.noteTrip): its trigger and the method refused. */
	| "throttle"
	/** The attack pause (ApronDemoServer.pauseForAttack): its trigger (`flood` or `burn`), valued by the hold in minutes. */
	| "attack"
	/** A heavy burn of mostly admitted traffic alerted the admins, valued by shadow dollars an hour. */
	| "burn"
	/**
	 * Refusals (src/refusals.ts): `error` (a JSON-RPC error: a `retry_after`'s
	 * message, else the error's name), `close` (a policy close: its code and
	 * reason) or `http` (the object's refusal of an upgrade or probe: status
	 * and message); then the reason, and the method or path. Valued by count,
	 * so sum `double1`, not the points.
	 */
	| "refusal"
	/**
	 * The SQLite database's occupied bytes (Store.databaseSize), valued by
	 * the size: from a full alarm (maintenance: about daily on a quiet Paid
	 * server, so a day may have none; more with uploads, live text or
	 * sweeps), at most once an hour per instance
	 * (ApronDemoServer.checkDatabaseSize). Take its max, not its sum.
	 */
	| "db_bytes"
	/** An email sent (ApronDemoServer.deliverEmail): a code's (`sign-in`, `sign-up` or `add`), or the notice to an address no longer on its account (`replaced` or `removed`). */
	| "email"
	/** One the mail service refused: its kind, as `email` has it, and the error code (`E_ACCOUNT_SUSPENDED`, `E_RECIPIENT_SUPPRESSED`, …), or `unknown`. */
	| "email_failed"
	/** An upload's write refused with 415 (handleUploadWrite): by its `declared` type, before the body is read, or its `contents`; then the declared type, `none` or `other`. */
	| "upload_refused"
	/**
	 * Something took 5 seconds or more (src/stalls.ts): its kind (`handler`,
	 * `queue`, `mutation`, `r2`, `push`, `analytics` or `storage`) and detail
	 * (the event, or the R2 operation); valued by count, with the worst and
	 * the total milliseconds in `double2` and `double3`.
	 */
	| "slow"
	/**
	 * An instance stayed in memory 3 minutes or more without hibernating
	 * (src/stalls.ts), then at most once per 15: what it had in flight
	 * (`none`, or `kind=count` pairs, with its guest (`anonymous`), not yet
	 * signed in (`pending`, `overdue` past the deadline) and closed but still
	 * listed (`closing`, `closing_min` since the oldest opened) sockets);
	 * valued by its age in minutes, with the events it
	 * handled since its last report and its open sockets in `double2` and
	 * `double3`.
	 */
	| "awake"
	/**
	 * A user active on a UTC day (ApronDemoServer.markActive): `read` the
	 * first frame or sign-in of a connection's day, `write` its first new
	 * message that day; then the tier (`registered`, `guest` or `bot`) and
	 * who: the user_id, or for a guest (a new id each sign-in) `g:` and an
	 * HMAC of its address key under a server secret, stable but not
	 * traceable to an address (ApronDemoServer.recordActive). At most one of
	 * each a connection a day; count
	 * distinct `blob4` for daily, weekly and monthly active users. Internal:
	 * the dataset is read only with the account's API token.
	 */
	| "active"
	/**
	 * A credential signed someone in, or was added to an account, counted
	 * once done (ApronDemoServer.completePasskeySignIn, signInKeyless,
	 * tokenEndpoint, and legacyPort's new passkey): its method
	 * (`passkey`, `email`, `ethereum`, `bluesky` or `invite`, a sign-up
	 * invite) and the outcome (`new` a new account, `login` one that existed,
	 * or `add` a sign-in added to the account signed in). Not a token that a
	 * client keeps and presents at each connection (a session, or a bot's,
	 * invited user's, device's or admin's token, or `/invite-reset`'s), nor a guest: `active`
	 * counts those. It does not say who.
	 */
	| "sign_in"
	/**
	 * A registered user's logged leave of a room (ApronDemoServer.noteLeft),
	 * which its membership record does not say the cause of (§4.2.2): how
	 * (`self`: a `room_leave` from one of the user's own connections;
	 * `removed`: `/kick` or `room_leave` with another user's `user_id`, by an admin,
	 * the room's creator or the bot's owner; `bot_sweep`: the idle bot
	 * sweep), the room_id, the user_id, who acted (the remover's user_id,
	 * else empty), the acting connection's origin (`none` without one), and
	 * the membership record's log_id. Internal, as `active` is: never sent
	 * to clients.
	 */
	| "membership_left";

export function recordMetric(dataset: AnalyticsEngineDataset | undefined, event: MetricEvent, details: readonly string[] = [], value: number | readonly number[] = 1): void {
	if (!dataset) return;
	try {
		dataset.writeDataPoint({ indexes: [event], blobs: [event, ...details], doubles: typeof value === "number" ? [value] : [...value] });
	} catch { /* a metric never breaks what it counts */ }
}
