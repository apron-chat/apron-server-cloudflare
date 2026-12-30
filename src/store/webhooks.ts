/*
 * Webhook storage (protocol §4.9.4, push kind `webhook`): each bot's
 * registrations (`webhooks`), and the day's call counters (rows of
 * `principal_limits`, through the core's limiter rows). Every registration
 * is also held in memory once read (`all`), so matching a message against
 * them reads no row; every write here refreshes that copy, and /purge and
 * /rename (sqlite-store.ts) drop it.
 */

import { WAKE_SCOPES } from "../domain";
import { WEBHOOK_LIMITS } from "../webhook";
import { StoreError } from "../store-error";
import { BOT_PREFIX } from "./limits";
import { dayCount, dayFor, integerColumn, parseJson, parseRoles, utf8Bytes } from "./rows";
import type { MessageSnapshot } from "./types";
import type { Sql, StoreCore } from "./core";
import { MAX_PUSH_URL_BYTES } from "../domain";
import { WEBHOOK_FILTERS_COLUMN_DDL, WEBHOOK_FILTERS_COLUMN_PROBE, WEBHOOKS_DDL } from "./schema";
import { GLOBAL_PRINCIPAL, userPrincipal } from "../principals";

/**
 * The trigger `records` (protocol §4.9.2) in a registration's bitmask:
 * every record of the account's rooms. Only a link of extension
 * `ext:remote` registers it here, with the mode `thin` (src/remote/).
 */
export const RECORDS_TRIGGER = 32;

/**
 * The trigger `reactions` (protocol §4.9.2) in a registration's bitmask:
 * other users' new reaction sets (§4.7) in the rooms the account joined.
 * Push kind `webhook` only: a web push carries a message, which cannot say
 * what a reaction changed (§4.9.3). Not a WAKE_SCOPES bit, so web push
 * never parses or advertises it.
 */
export const REACTIONS_TRIGGER = 64;

/** The triggers a webhook registration may hold: those that select messages, `records` (ext:remote's links) and `reactions`. */
export const WEBHOOK_TRIGGER_BITS = WAKE_SCOPES.mentions | WAKE_SCOPES.replies | WAKE_SCOPES.private | WAKE_SCOPES.joined | RECORDS_TRIGGER | REACTIONS_TRIGGER;

/**
 * A registration's filters (extension `ext:push_filters`), as
 * `push_register` sends them in `ext.push_filters`: each key a trigger,
 * applied only while the registration holds that trigger. This server
 * applies only those of `reactions`.
 */
export interface PushFilters {
  reactions?: {
    /** The trigger matches a change, on any message, that adds or removes one of these (each as kept: fully qualified, §4.7). */
    emojis?: string[];
    /** The trigger matches a change, on the account's own messages, that adds or removes one of these (kept as `emojis`). */
    emojis_on_mine?: string[];
    /** The trigger also matches in public rooms that the account has not joined; absent for false. */
    all_public_rooms?: true;
  };
}

/** The states a webhook is in (protocol §4.9.1, §4.9.4); `paused` while its bot's owner paused it. */
export type WebhookState = "verifying" | "on" | "failing" | "paused";
/** A webhook's mode (protocol §4.9.4): `full` calls carry the records, `thin` ones only the rooms that have new ones. */
export type WebhookMode = "full" | "thin";

/** One webhook registration (protocol §4.9.4). */
export interface WebhookRecord {
  userId: string;
  /** The endpoint, as `new URL(url).href` spells it. */
  url: string;
  /** The endpoint ID its signatures carry: unique, with no `.`, kept while the registration is. */
  endpointId: string;
  /** The server's address the registering connection reached (§1), as each call's `server`. */
  server: string;
  /** Its triggers (protocol §4.9.2), a WAKE_SCOPES bitmask, never 0. */
  triggers: number;
  mode: WebhookMode;
  state: WebhookState;
  /**
   * Why its latest verification or delivery failed, as `<subject>: <reason>`
   * (`verification` or `delivery`, protocol §4.9.1), if one has since it was
   * last `on`.
   */
  reason?: string;
  /** Calls given up in a row since the last that succeeded. */
  failures: number;
  /** Its filters (extension `ext:push_filters`), absent for none. */
  filters?: PushFilters;
  createdMs: number;
  updatedMs: number;
}

interface RawWebhookRow {
  user_id: string;
  url: string;
  endpoint_id: string;
  server: string;
  wake: number;
  format: string;
  state: string;
  error: string;
  failures: number;
  created_ms: number;
  updated_ms: number;
  filters: string;
}

/**
 * The columns: `wake` holds the triggers, `format` the mode, `error` the
 * reason, as earlier code named them, and `filters` the filters as JSON
 * (`''` for none; WEBHOOK_FILTERS_COLUMN_DDL).
 */
const COLUMNS = "user_id, url, endpoint_id, server, wake, format, state, error, failures, created_ms, updated_ms, filters";
/** Largest filters kept, in bytes of JSON: what `ext.push_filters` may hold (MAX_FILTER_EMOJIS of MAX_EMOJI_BYTES) with room to spare. */
const MAX_FILTERS_BYTES = 2_048;
/** Longest `reason` kept, in bytes. */
const MAX_REASON_BYTES = 200;
/** Limiter scope of the day's call counters: `global`, and `user:<user_id>` for each bot. */
export const WEBHOOK_CALL_SCOPE = "webhook";

/**
 * A stored reason as `<subject>: <reason>`. Rows written by earlier code
 * start with an ISO time and say `call failed:` or `verification failed:`;
 * their frame failures, which a reason no longer records, read as none.
 */
export function storedReason(text: string): string {
  const bare = text.replace(/^\d{4}-\d{2}-\d{2}T\S+ /, "");
  const legacy = /^(call|verification) failed: (.*)$/s.exec(bare);
  if (legacy) return `${legacy[1] === "call" ? "delivery" : "verification"}: ${legacy[2]}`;
  return /^(frame \d+ failed|frames not run|only the first \d+ frames)/.test(bare) ? "" : bare;
}

/**
 * Filters as stored, from their JSON: only what this server applies, each
 * value of its type (anything else is left out, as none). Undefined for none.
 */
export function storedFilters(text: string | null | undefined): PushFilters | undefined {
  if (!text) return undefined;
  const value = parseJson<unknown>(text, null);
  if (!value || typeof value !== "object") return undefined;
  const reactions = (value as Record<string, unknown>).reactions;
  if (!reactions || typeof reactions !== "object") return undefined;
  const { emojis, emojis_on_mine: emojisOnMine, all_public_rooms: allPublic } = reactions as Record<string, unknown>;
  const kept: NonNullable<PushFilters["reactions"]> = {
    ...(Array.isArray(emojis) ? { emojis: emojis.filter((emoji): emoji is string => typeof emoji === "string") } : {}),
    ...(Array.isArray(emojisOnMine) ? { emojis_on_mine: emojisOnMine.filter((emoji): emoji is string => typeof emoji === "string") } : {}),
    ...(allPublic === true ? { all_public_rooms: true as const } : {}),
  };
  return Object.keys(kept).length ? { reactions: kept } : undefined;
}

/** Filters as the `filters` column holds them: JSON, or `''` for none. */
function filtersColumn(filters: PushFilters | undefined): string {
  const kept = storedFilters(filters ? JSON.stringify(filters) : "");
  return kept ? JSON.stringify(kept) : "";
}

function record(row: RawWebhookRow): WebhookRecord {
  const state = (["verifying", "on", "failing", "paused"] as const).find((value) => value === row.state) ?? "failing";
  const reason = row.error ? storedReason(row.error) : "";
  const filters = storedFilters(row.filters);
  return {
    userId: row.user_id, url: row.url, endpointId: row.endpoint_id, server: row.server, triggers: integerColumn(row.wake),
    // `knock`, the mode's name before protocol v11's final revision, is `thin`.
    mode: row.format === "thin" || row.format === "knock" ? "thin" : "full", state, ...(reason ? { reason } : {}),
    failures: integerColumn(row.failures), ...(filters ? { filters } : {}), createdMs: integerColumn(row.created_ms), updatedMs: integerColumn(row.updated_ms),
  };
}

function shortReason(text: string): string {
  let cut = text;
  while (utf8Bytes(cut) > MAX_REASON_BYTES) cut = [...cut].slice(0, -1).join("");
  return cut;
}

/**
 * Whether a webhook is stopped after WEBHOOK_LIMITS.failingAfter calls in a
 * row were given up (recipes/bot.md: stop calling when most calls fail):
 * stored as `failing` with that count, so code before this reads it as it
 * did, and reported as `paused`, with its `delivery: …` reason (protocol
 * §4.9.1: `paused` while server policy stops the deliveries). Registering
 * again ends it; a pause by its bot's owner is state `paused`, with no reason.
 */
export function webhookStopped(hook: Pick<WebhookRecord, "state" | "failures">): boolean {
  return hook.state === "failing" && hook.failures >= WEBHOOK_LIMITS.failingAfter;
}

/**
 * Whether an account may hold a webhook: an owner's bot (`bot_<owner>`, an
 * identity of tier `bot`), or a registered user with the role `bot`. A
 * connection's tier is `registered` for both.
 */
export function webhookAccount(userId: string, tier: string, roles: readonly string[]): boolean {
  return tier === "bot" || (tier === "registered" && (userId.startsWith(BOT_PREFIX) || roles.includes("bot")));
}

/** Webhooks (protocol §4.9.4) over the store's core: the Webhooks part's implementation. */
export class WebhooksModule {
  /** Every registration, once read: what a message is matched against with no SQL. */
  private cache: WebhookRecord[] | undefined;

  /** Whether this instance has made sure the table exists (WEBHOOKS_DDL), with its `filters` column (WEBHOOK_FILTERS_COLUMN_DDL). */
  private tableReady = false;

  /** The day each call allowance was found spent on (chargeCall): `global`, and `user:<user_id>` for each bot. */
  private readonly spentOn = new Map<string, string>();

  constructor(private readonly core: StoreCore) {
    // /purge and the dormant prune make the table inside their transaction: if that
    // rolls back, so does the table, and the next read probes for it again.
    let ready = false;
    core.journal({ begin: () => { ready = this.tableReady; }, commit: () => {}, rollback: () => { this.tableReady = ready; } });
  }

  /**
   * Makes the table where an object made before it lacks it, and adds its
   * `filters` column where a table made before that lacks it (the probe
   * reads no row), once an instance. Every query here runs after `all`,
   * whose read finds whether both are there, and so does /purge, which
   * names the table. Kept as made only once the transaction that made it
   * commits (the journal).
   */
  ensureTable(sql: Sql): void {
    if (this.tableReady) return;
    sql.exec(WEBHOOKS_DDL);
    try {
      sql.rows(WEBHOOK_FILTERS_COLUMN_PROBE);
    } catch (error) {
      if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
      sql.exec(WEBHOOK_FILTERS_COLUMN_DDL);
    }
    this.tableReady = true;
  }

  /** How many distinct URLs these users' registrations name between them, as one user would hold them (/merge-accounts). */
  urlsOf(sql: Sql, userIds: readonly string[]): number {
    this.ensureTable(sql);
    const marks = userIds.map(() => "?").join(", ");
    return Number(sql.rows<{ count: number }>(`SELECT COUNT(DISTINCT url) AS count FROM webhooks WHERE user_id IN (${marks})`, ...userIds)[0]?.count ?? 0);
  }

  /** Forgets the copy in memory, after a write this module did not make (/purge, /rename). */
  invalidate(): void {
    this.cache = undefined;
  }

  /** Every registration, at most WEBHOOK_LIMITS.perServer: from memory, else one range read. */
  all(now = this.core.clock.now()): readonly WebhookRecord[] {
    if (this.cache) return this.cache;
    this.core.ensureReady();
    const rows = this.core.reserved("webhooks", { reads: 8 + WEBHOOK_LIMITS.perServer, writes: 4 }, false, now, (sql) => {
      const read = () => sql.rows<RawWebhookRow>(`SELECT ${COLUMNS} FROM webhooks LIMIT ?`, WEBHOOK_LIMITS.perServer);
      if (this.tableReady) return read();
      // The read itself is the probe: only an object made before the table, or before its
      // `filters` column, lacks it.
      try {
        const found = read();
        this.tableReady = true;
        return found;
      } catch (error) {
        if (!/no such (table|column)/i.test(error instanceof Error ? error.message : String(error))) throw error;
      }
      this.ensureTable(sql);
      return read();
    });
    this.cache = rows.map(record);
    return this.cache;
  }

  /** A user's registrations, from memory (all). */
  of(userId: string, now?: number): WebhookRecord[] {
    return this.all(now).filter((hook) => hook.userId === userId);
  }

  /**
   * `push_register` kind `webhook`: keeps the user's registration of `url`.
   * Only for accounts webhookAccount allows (`denied` otherwise), read from
   * the identity row. Registering a held `url` again keeps its `endpoint_id`
   * and its state (protocol §4.9.1), and changes its triggers, mode,
   * server and filters (ext:push_filters: none given leaves none); one `verifying` or `failing` is verified again, staying as it is
   * (its `reason` kept) until the verification decides; one its owner
   * paused stays paused. A new one starts `verifying`, with a fresh
   * `endpoint_id`, within WEBHOOK_LIMITS.perUser for the user and perServer
   * for the server (`denied` past either). `verify` says whether the caller
   * sends an endpoint verification now.
   */
  register(input: { userId: string; url: string; server: string; triggers: number; mode: WebhookMode; endpointId: string; filters?: PushFilters; now?: number }): { hook: WebhookRecord; verify: boolean } {
    this.core.ensureReady();
    if (utf8Bytes(input.url) > MAX_PUSH_URL_BYTES) throw new StoreError("too_large", "url is too long");
    if (!Number.isInteger(input.triggers) || input.triggers <= 0 || (input.triggers & ~WEBHOOK_TRIGGER_BITS) !== 0) {
      throw new StoreError("invalid_params", "triggers must select a trigger this server supports for webhooks");
    }
    // Registering again replaces the filters: none given, none kept (ext:push_filters).
    const filters = filtersColumn(input.filters);
    if (utf8Bytes(filters) > MAX_FILTERS_BYTES) throw new StoreError("too_large", "ext.push_filters is too large");
    const now = input.now ?? this.core.clock.now();
    const all = this.all(now);
    const rows = WEBHOOK_LIMITS.perUser + 2;
    const result = this.core.reserved("registerWebhook", { reads: 16 + 2 * rows, writes: 16 + 4 * rows }, false, now, (sql) => sql.transaction(() => {
      const effective = this.core.effectiveNow(now);
      const identity = sql.identityRow(input.userId);
      if (!identity || !webhookAccount(identity.user_id, identity.tier, parseRoles(identity.roles_json))) {
        throw new StoreError("denied", "Only bots may register a webhook here");
      }
      const existing = sql.rows<RawWebhookRow>(`SELECT ${COLUMNS} FROM webhooks WHERE user_id = ? AND url = ? LIMIT 1`, input.userId, input.url)[0];
      if (!existing) {
        if (all.filter((hook) => hook.userId === input.userId).length >= WEBHOOK_LIMITS.perUser) {
          throw new StoreError("denied", `Accounts hold at most ${WEBHOOK_LIMITS.perUser} webhooks; unregister one first`);
        }
        if (all.length >= WEBHOOK_LIMITS.perServer) throw new StoreError("denied", "This server holds as many webhooks as it can");
        sql.ensureGrowthCapacity(2 * MAX_PUSH_URL_BYTES + utf8Bytes(filters));
        sql.exec(
          `INSERT INTO webhooks (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, 'verifying', '', 0, ?, ?, ?)`,
          input.userId, input.url, input.endpointId, input.server, input.triggers, input.mode, effective, effective, filters,
        );
        return { row: { ...record({ user_id: input.userId, url: input.url, endpoint_id: input.endpointId, server: input.server, wake: input.triggers, format: input.mode, state: "verifying", error: "", failures: 0, created_ms: effective, updated_ms: effective, filters }) }, verify: true };
      }
      const held = record(existing);
      // Stopped after calls given up in a row (webhookStopped): registering again ends that, and it
      // is `failing`, its reason kept, until the verification this starts passes (§4.9.1).
      const failures = webhookStopped(held) ? 0 : held.failures;
      const changed = held.triggers !== input.triggers || held.mode !== input.mode || held.server !== input.server || existing.format !== input.mode || failures !== held.failures
        || existing.filters !== filters;
      if (changed) {
        if (utf8Bytes(filters) > utf8Bytes(existing.filters)) sql.ensureGrowthCapacity(utf8Bytes(filters));
        sql.exec(
          "UPDATE webhooks SET wake = ?, format = ?, server = ?, failures = ?, filters = ?, updated_ms = ? WHERE user_id = ? AND url = ?",
          input.triggers, input.mode, input.server, failures, filters, effective, input.userId, input.url,
        );
      }
      const { filters: _held, ...rest } = held;
      const kept = storedFilters(filters);
      const row: WebhookRecord = { ...rest, triggers: input.triggers, mode: input.mode, server: input.server, failures, ...(kept ? { filters: kept } : {}), ...(changed ? { updatedMs: effective } : {}) };
      return { row, verify: held.state === "verifying" || held.state === "failing" };
    }));
    this.invalidate();
    return { hook: result.row, verify: result.verify };
  }

  /** `push_unregister`: removes the user's registration of `url`, if any; whether one went. No SQL when none is held. */
  remove(input: { userId: string; url: string; now?: number }): boolean {
    const now = input.now ?? this.core.clock.now();
    if (!this.all(now).some((hook) => hook.userId === input.userId && hook.url === input.url)) return false;
    this.core.reserved("removeWebhook", { reads: 8, writes: 8 }, false, now, (sql) => {
      sql.exec("DELETE FROM webhooks WHERE user_id = ? AND url = ?", input.userId, input.url);
    });
    this.invalidate();
    return true;
  }

  /** Removes a registration by its endpoint, as a 410 asks (§4.9.1), or as its bot's owner does. */
  forget(input: { userId: string; endpointId: string; now?: number }): boolean {
    const now = input.now ?? this.core.clock.now();
    const hook = this.all(now).find((entry) => entry.userId === input.userId && entry.endpointId === input.endpointId);
    if (!hook) return false;
    this.core.reserved("forgetWebhook", { reads: 8, writes: 8 }, false, now, (sql) => {
      sql.exec("DELETE FROM webhooks WHERE user_id = ? AND url = ? AND endpoint_id = ?", hook.userId, hook.url, hook.endpointId);
    });
    this.invalidate();
    return true;
  }

  /**
   * Sets a registration's state and `reason` (null clears it, undefined
   * keeps it), and its count of failures (`increment` adds one to the count
   * it has now), only while it is still the same registration (its
   * `endpoint_id`) and, with `from`, in one of those states now, so work
   * that ends long after it began (a call retried for minutes, a
   * verification) changes nothing its bot's owner or a newer verification
   * decided meanwhile: a pause, a removal, a reset. Compare-and-set: the
   * write names the state and count it was decided from, which the copy in
   * memory holds, as every write here refreshes it. The registration as it
   * is after, or undefined where it is gone or not in `from` (nothing
   * written). One primary-key write; none when nothing changes.
   */
  update(input: { userId: string; endpointId: string; state?: WebhookState; reason?: string | null; failures?: number | "increment"; from?: readonly WebhookState[]; now?: number }): WebhookRecord | undefined {
    const now = input.now ?? this.core.clock.now();
    const hook = this.all(now).find((entry) => entry.userId === input.userId && entry.endpointId === input.endpointId);
    if (!hook || (input.from && !input.from.includes(hook.state))) return undefined;
    const state = input.state ?? hook.state;
    const reason = input.reason === undefined ? hook.reason ?? "" : input.reason === null ? "" : shortReason(input.reason);
    const failures = input.failures === "increment" ? hook.failures + 1 : input.failures ?? hook.failures;
    if (state === hook.state && reason === (hook.reason ?? "") && failures === hook.failures) return hook;
    const written = this.core.reserved("updateWebhook", { reads: 8, writes: 8 }, false, now, (sql) => sql.exec(
      "UPDATE webhooks SET state = ?, error = ?, failures = ?, updated_ms = ? WHERE user_id = ? AND url = ? AND endpoint_id = ? AND state = ? AND failures = ?",
      state, reason, failures, this.core.effectiveNow(now), hook.userId, hook.url, hook.endpointId, hook.state, hook.failures,
    ).rowsWritten ?? 1);
    this.invalidate();
    // Changed under the copy in memory (it never is while every write goes through here): read again.
    if (!written) return undefined;
    const { reason: _previous, ...rest } = hook;
    return { ...rest, state, failures, ...(reason ? { reason } : {}) };
  }

  /**
   * Charges one call or verification to the server's `callsPerDay` and the
   * bot's `callsPerUserDay` (WEBHOOK_LIMITS), as it is made, delivered or
   * not: whether it may go. Two limiter rows, written only when it may. An
   * allowance found spent is remembered for the rest of its day (spent).
   */
  chargeCall(userId: string, now = this.core.clock.now()): boolean {
    this.core.ensureReady();
    return this.core.reserved("chargeWebhookCall", { reads: 16, writes: 16 }, false, now, (sql) => sql.transaction(() => {
      const effective = this.core.effectiveNow(now);
      const day = dayFor(effective);
      const server = sql.limitRow(WEBHOOK_CALL_SCOPE, GLOBAL_PRINCIPAL, effective);
      const bot = sql.limitRow(WEBHOOK_CALL_SCOPE, userPrincipal(userId), effective);
      const sent = dayCount(server, "posts_day", day);
      const received = dayCount(bot, "posts_day", day);
      if (sent >= WEBHOOK_LIMITS.callsPerDay) this.spentOn.set(GLOBAL_PRINCIPAL, day);
      if (received >= WEBHOOK_LIMITS.callsPerUserDay) this.spentOn.set(userPrincipal(userId), day);
      if (sent >= WEBHOOK_LIMITS.callsPerDay || received >= WEBHOOK_LIMITS.callsPerUserDay) return false;
      sql.updateLimitRow(server, { day, posts_day: sent + 1 }, effective);
      sql.updateLimitRow(bot, { day, posts_day: received + 1 }, effective);
      return true;
    }));
  }

  /**
   * Whether the server's or the bot's call allowance is known spent for
   * today: what chargeCall found, in memory, so a call past it is skipped
   * before anything is read or signed for it. No SQL; after a restart, the
   * first chargeCall refused finds it again.
   */
  spent(userId: string, now = this.core.clock.now()): boolean {
    if (!this.spentOn.size) return false;
    const day = dayFor(this.core.effectiveNow(now));
    return this.spentOn.get(GLOBAL_PRINCIPAL) === day || this.spentOn.get(userPrincipal(userId)) === day;
  }

  /**
   * The room a retained message is in now, deleted or not, for a call
   * token's room limits (protocol §4.9.4): null when unknown or expired.
   * One metered lookup.
   */
  messageRoom(messageId: string, now = this.core.clock.now()): string | null {
    this.core.ensureReady();
    return this.core.reserved("webhookMessageRoom", { reads: 8 }, false, now, (sql) => sql.currentMessage(messageId, sql.logState().history_floor)?.room_id ?? null);
  }

  /**
   * A message as it is now, for a call's `reply_to` (protocol §4.9.4: the
   * replied-to message as a full snapshot): null when unknown, expired or
   * deleted. One metered lookup.
   */
  message(messageId: string, now = this.core.clock.now()): MessageSnapshot | null {
    this.core.ensureReady();
    return this.core.reserved("webhookMessage", { reads: 8 }, false, now, (sql) => {
      const row = sql.currentMessage(messageId, sql.logState().history_floor);
      const snapshot = row ? parseJson<MessageSnapshot>(row.snapshot_json) : null;
      return snapshot && !snapshot.deleted ? snapshot : null;
    });
  }

  /**
   * A message's current snapshot, a tombstone included, for a call that
   * carries a reaction set (protocol §4.9.4: the current snapshot of the
   * message): null when SQLite holds it no longer (unknown, expired, or
   * moved down to a tier below). One metered lookup.
   */
  snapshot(messageId: string, now = this.core.clock.now()): MessageSnapshot | null {
    this.core.ensureReady();
    return this.core.reserved("webhookSnapshot", { reads: 8 }, false, now, (sql) => {
      const row = sql.currentMessage(messageId, sql.logState().history_floor);
      return row ? parseJson<MessageSnapshot>(row.snapshot_json) : null;
    });
  }

  /** Calls made today, for `/status`. */
  callsToday(now = this.core.clock.now()): number {
    this.core.ensureReady();
    return this.core.reserved("webhookCallsToday", { reads: 8 }, false, now, (sql) => {
      const row = sql.rows<{ day: string; posts_day: number }>(
        "SELECT day, posts_day FROM principal_limits WHERE scope = ? AND principal_key = ? LIMIT 1", WEBHOOK_CALL_SCOPE, GLOBAL_PRINCIPAL,
      )[0];
      return dayCount(row, "posts_day", dayFor(this.core.effectiveNow(now)));
    });
  }
}
