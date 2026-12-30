/*
 * Storage of extension `ext:remote` (recipes/trusted_federation.md; the
 * code is src/remote/): what an owner keeps of its links and remote users,
 * and what a mirror keeps of its copies and of what it mirrors. Present
 * only where the deploy sets REMOTE_SELF (StoreConfig.remote).
 *
 * Additive, without a new schema version, so a rollback to code without
 * it keeps everything else and ignores it: three tables, made on first use
 * (REMOTE_DDL) in any object, and two `_meta` records, absent until used.
 *
 * - `remote_users`: each remote user by its server and exact ID (the
 *   recipe's identity of a remote user), with its `user_id` here, the link
 *   that wrote it (`via`, when it is not `server`), and, on a mirror, its
 *   `user_id` on the server it was copied from (`peer_id`), to map requests
 *   back. Its identity row holds its `ext.remote`, which its user objects
 *   carry.
 * - `remote_copies`: each copy a mirror wrote, by its `message_id`, with the
 *   server it was copied from and the original's `message_id` (a tombstone
 *   has no `ext`, so this is how a later snapshot finds its copy),
 *   whether an admin or a moderator here hid it, and the owner's `log_id` of
 *   the latest snapshot (`seen`) and reactions record (`reactions_seen`) it
 *   took, so that one read again, or late, changes nothing (columns added
 *   where an object's table is from before them, which older code ignores).
 *   A row goes with its copy's current state when history retention discards
 *   it (forgetCopy).
 * - `remote_copy_embeds`: for a copy whose owner's embeds have `embed_id`s,
 *   which of this server's `embed_id`s each of them is on the copy (a JSON
 *   object, owner's to this server's), so the owner's later save keeps,
 *   adds and removes the right ones (§4.8.2). Written in the copy's commit;
 *   it goes with the copy's `remote_copies` row.
 * - `remote_left`: the rooms another user removed a remote user from, which
 *   its link's next write does not join it to again.
 * - `_meta` `remote_links`: the link accounts, by `user_id`, each with the
 *   server it is bound to; at most MAX_LINKS.
 * - `_meta` `remote_mirror`: what this server mirrors (MirrorState).
 * - `_meta` `remote_user_counts`: how many remote users each server's link
 *   (or the owner that relays them) has here, by owner (remoteOwner), for
 *   the caps on them. Remote users are no accounts: they count here, never
 *   in `identity_count`. Absent until first read, when it is counted from
 *   `remote_users` (SqliteStore.remoteUserCounts), and the remote users
 *   that earlier versions counted as accounts leave `identity_count`.
 * - `_meta` `remote_leaving`: the rooms links left whose remote users are
 *   still to leave them (Federation.linkLeft), so a leave cut short part way
 *   is finished on the next alarm.
 * - `_meta` `remote_retiring`: the servers whose remote users are being
 *   removed (Federation.retire), page by page, so an eviction part way is
 *   finished on the next alarm, each with whether a revoke asked.
 */

import { StoreError } from "../store-error";
import type { Sql, StoreCore } from "./core";
import { clone, isPlainObject, parseJson } from "./rows";
import { PUBLIC_ROOMS, roomKind } from "./schema";

/** The most link accounts one server keeps. */
export const MAX_LINKS = 32;
/** `_meta` key of the link accounts. */
export const META_REMOTE_LINKS = "remote_links";
/** `_meta` key of what this server mirrors. */
const META_REMOTE_MIRROR = "remote_mirror";
/** `_meta` key of the remote users each owner has here (remoteOwner). */
const META_REMOTE_USER_COUNTS = "remote_user_counts";
/** `_meta` key of the servers whose remote users are being removed. */
const META_REMOTE_RETIRING = "remote_retiring";
/** `_meta` key of the leaves of links still to finish. */
const META_REMOTE_LEAVING = "remote_leaving";

export const REMOTE_DDL = `
  CREATE TABLE IF NOT EXISTS remote_users (
    server TEXT NOT NULL,
    remote_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    via TEXT NOT NULL DEFAULT '',
    peer_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (server, remote_id)
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX IF NOT EXISTS remote_users_user_idx ON remote_users (user_id);
  CREATE INDEX IF NOT EXISTS remote_users_peer_idx ON remote_users (peer_id) WHERE peer_id != '';
  CREATE TABLE IF NOT EXISTS remote_copies (
    message_id TEXT PRIMARY KEY,
    server TEXT NOT NULL,
    original_id TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0,
    seen INTEGER NOT NULL DEFAULT 0,
    reactions_seen INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX IF NOT EXISTS remote_copies_original_idx ON remote_copies (server, original_id);
  CREATE TABLE IF NOT EXISTS remote_copy_embeds (
    message_id TEXT PRIMARY KEY,
    embeds_json TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS remote_left (
    user_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    PRIMARY KEY (user_id, room_id)
  ) WITHOUT ROWID;
`;

/** Finds whether `remote_copies` has its columns `seen` and `reactions_seen`, reading no row; and what adds them. */
/**
 * The remote users' indexes of the relayed ones and of their `user_id`s
 * lowercased: made with the tables while there are no remote users, else
 * by cleanup, charged to maintenance (SqliteStore.ensureRemoteIndexes), as
 * an object from before them may hold many.
 */
const REMOTE_INDEXES_DDL = `
  CREATE INDEX IF NOT EXISTS remote_users_via_idx ON remote_users (via) WHERE via != '';
  CREATE INDEX IF NOT EXISTS remote_users_folded_idx ON remote_users (lower(user_id));
`;
/** Fails with "no such index" (or table) unless the remote users' indexes are there; reads no row. */
const REMOTE_INDEXES_PROBES = [
  "SELECT 1 FROM remote_users INDEXED BY remote_users_folded_idx WHERE lower(user_id) = '' LIMIT 0",
  "SELECT 1 FROM remote_users INDEXED BY remote_users_via_idx WHERE via = '-' AND via != '' LIMIT 0",
];
const REMOTE_SEEN_PROBE = "SELECT reactions_seen FROM remote_copies LIMIT 0";
const REMOTE_SEEN_DDL = [
  "ALTER TABLE remote_copies ADD COLUMN seen INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE remote_copies ADD COLUMN reactions_seen INTEGER NOT NULL DEFAULT 0",
];

/**
 * A server whose remote users are being removed (`_meta` `remote_retiring`).
 * `revoked`: `/remote revoke` asked, which only a new link or mirror of it
 * stops; else its link and mirror ended, and a link back in a room stops it too.
 */
export interface RetiringServer {
  server: string;
  revoked?: true;
}

/** A link's leave of a room still to finish (`_meta` `remote_leaving`): the membership record's `log_id` tells a later leave of the same room. */
export interface LinkLeave {
  link: string;
  room: string;
  log_id: string;
}

/** A link account's binding (`_meta` `remote_links`). */
export interface RemoteLinkRecord {
  server: string;
}

/** A remote user as `remote_users` keeps it. */
export interface RemoteUserRecord {
  server: string;
  remoteId: string;
  userId: string;
  /** The link that wrote it, when it is not `server`. */
  via?: string;
  /** Its `user_id` on the server it was copied from (a mirror's), when known. */
  peerId?: string;
}

/** One mirror room: a local room that shows `owner_room` of the owner `server`. */
export interface MirrorRoom {
  room_id: string;
  server: string;
  owner_room: string;
  /** The owner's log ID when mirroring began: older records are not copied. */
  start: number;
  /** Present until the mirror room, or some of its threads, have all that the owner's have since `start`; those are not kept up with the other rooms until then. */
  filling?: MirrorFilling;
  /** The owner's rooms (this one, or threads of it) whose members the owner's list left out: asked for one by one. */
  members?: Record<string, { tries?: number; after?: number }>;
  /** The owner's threads that could have no mirror thread here, such as past a limit on rooms, and when that is tried again (ms). */
  left_out?: Record<string, number>;
  /** The owner's threads of the room that the link joined, each with its mirror thread here. */
  threads: Record<string, string>;
  /** Set once the link left the owner's room, or this server unshared it: it takes no more records or writes. */
  unshared?: true;
  /** The owner's threads that the link left: their mirror threads take no more records or writes. */
  stopped?: string[];
}

/**
 * How far a mirror room is filled in (Federation.fillRoom), kept as each step
 * is done, so that a lost connection, a limit of the owner's or an eviction
 * costs none of them.
 */
export interface MirrorFilling {
  /** The owner's threads that are filled in, the room and its others being kept up; without it, the whole room is. */
  threads?: string[];
  /** Set once the owner's members and threads are here. */
  listed?: true;
  /** The room's own place in the owner's log: its records up to it are here. */
  read: number;
  /** How often the next step failed, and when it may be tried again (ms). */
  tries?: number;
  after?: number;
}

/** A join or leave of this server's user, or their new name, that the owner has not answered yet. */
export interface QueuedChange {
  user_id: string;
  /** The room there and whether they joined it; without both, it is their name alone. */
  owner_room?: string;
  joined?: boolean;
  /** The request `id`, fixed when queued, so a resend is the owner's duplicate. */
  id: string;
  /** How often it was sent without an answer that decides it, and when it may go again (ms). */
  tries?: number;
  after?: number;
}

/**
 * The `id` of a queued change, queued at `at`: `<user_id>:name:<at>`, or
 * `<user_id>:join:<owner room>:<at>` (`leave`), the one way it is made.
 */
export function queuedChangeId(change: Pick<QueuedChange, "user_id" | "owner_room" | "joined">, at: number): string {
  return `${change.user_id}:${change.owner_room === undefined ? "name" : `${change.joined ? "join" : "leave"}:${change.owner_room}`}:${at}`;
}

/**
 * A write this mirror sent the owner for one of its users, kept until the
 * owner's record of it arrives (the recipe's Attribution): only such a
 * record, or one that deletes a copy of the user's message, writes as this
 * server's own user. Its fields name what the record will be of.
 */
export interface SentRequest {
  /** The request `id` sent: a resend replaces it. */
  id: string;
  /** The local user it was sent for. */
  user_id: string;
  /** `message` (a new message or a save), `reactions`, or `room_set` (a new thread). */
  method: "message" | "reactions" | "room_set";
  /** A new message's owner room, or a new thread's parent there. */
  owner_room?: string;
  /** The owner's message that a save or a reactions set is of. */
  message_id?: string;
  /** When it was sent (ms): kept for a week at most, as Go's aprond keeps its grants. */
  at: number;
}

/** What this server mirrors of one owner. */
export interface MirrorServer {
  /** The newest link token (from the latest `/remote connect`); empty once revoked here or refused there. */
  token: string;
  /** When the owner refused the token for good (Federation.refused), until a new `/remote connect`. */
  refused?: number;
  /** The owner's log ID this mirror has read through. */
  cursor: number;
  /** The owner's webhook for this mirror, once registered: its `endpoint_id`, and the owner's signature keys. */
  endpoint_id?: string;
  keys?: string[];
  /** Joins, leaves and names not yet answered. */
  memberships?: QueuedChange[];
  /**
   * When this mirror last found every one of its users in the owner's
   * rooms that it is in here, or joined there again those it did not
   * (Federation.rejoinMissing); absent, not since the latest `/remote connect`.
   */
  members_checked?: number;
  /** Writes sent for this server's users whose records have not arrived yet (SentRequest). */
  sent?: SentRequest[];
}

/** What this server mirrors (`_meta` `remote_mirror`). */
export interface MirrorState {
  rooms: MirrorRoom[];
  servers: Record<string, MirrorServer>;
}

interface RawRemoteUserRow {
  server: string;
  remote_id: string;
  user_id: string;
  via: string;
  peer_id: string;
}

function userRecord(row: RawRemoteUserRow): RemoteUserRecord {
  return {
    server: row.server, remoteId: row.remote_id, userId: row.user_id,
    ...(row.via ? { via: row.via } : {}), ...(row.peer_id ? { peerId: row.peer_id } : {}),
  };
}

/**
 * The server whose link writes a remote user, which it belongs to: `via`,
 * the link that relays it, or else its own server. Its caps, and its
 * removal when that server's link and mirror both end, go by it.
 */
export function remoteOwner(user: { server: string; via?: string }): string {
  return user.via ?? user.server;
}

/** The SQL condition on `remote_users` (two `?`, both the owner) of an owner's remote users, by the primary key or the index of `via`. */
const REMOTE_OWNER_WHERE = "((server = ? AND via = '') OR (via = ? AND via != ''))";

/** The tables of ext:remote with a `user_id` column, which /purge and the dormant prune clear of the users they remove. */
export const REMOTE_USER_TABLES = ["remote_users", "remote_left"] as const;

/** Extension `ext:remote`'s storage over the store's core (the Remote part's implementation). */
export class RemoteModule {
  /** Whether this instance has made sure the tables exist (REMOTE_DDL). */
  private tablesReady = false;
  /** Whether the remote users' indexes (REMOTE_INDEXES_DDL) are known to be there. */
  indexesReady = false;
  /** `_meta` `remote_links`, once read. */
  private linksCache: Record<string, RemoteLinkRecord> | undefined;
  /** `_meta` `remote_mirror`, once read. */
  private mirrorCache: MirrorState | undefined;
  /** `_meta` `remote_user_counts`, once read. */
  private countsCache: Record<string, number> | undefined;

  constructor(private readonly core: StoreCore) {
    // Tables made in a transaction that rolls back are made again; so are the records read in one.
    let ready = false;
    let indexed = false;
    let links: Record<string, RemoteLinkRecord> | undefined;
    let mirror: MirrorState | undefined;
    let counts: Record<string, number> | undefined;
    core.journal({
      begin: () => { ready = this.tablesReady; indexed = this.indexesReady; links = this.linksCache; mirror = this.mirrorCache; counts = this.countsCache; },
      commit: () => {},
      rollback: () => { this.tablesReady = ready; this.indexesReady = indexed; this.linksCache = links; this.mirrorCache = mirror; this.countsCache = counts; },
    });
  }

  /** Makes the tables where they are missing, once an instance (REMOTE_DDL is idempotent). */
  ensureTables(sql: Sql): void {
    if (this.tablesReady) return;
    sql.exec(REMOTE_DDL);
    try {
      sql.rows(REMOTE_SEEN_PROBE);
    } catch (error) {
      if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
      for (const ddl of REMOTE_SEEN_DDL) sql.exec(ddl);
    }
    if (!this.indexesReady && !sql.rows("SELECT 1 FROM remote_users LIMIT 1").length) this.makeIndexes(sql);
    this.tablesReady = true;
  }

  /** Whether the remote users' table is there without its indexes (REMOTE_INDEXES_DDL), reading no row. With no table, ensureTables makes both. */
  indexesMissing(sql: Sql): boolean {
    try {
      for (const probe of REMOTE_INDEXES_PROBES) sql.rows(probe);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (/no such table/i.test(text)) return false;
      if (/no such index/i.test(text)) return true;
      throw error;
    }
    this.indexesReady = true;
    return false;
  }

  /** Makes the remote users' indexes: a read of every remote user's row, and an index row each. */
  makeIndexes(sql: Sql): void {
    sql.exec(REMOTE_INDEXES_DDL);
    this.indexesReady = true;
  }

  // ---- links ----

  /** The link accounts by `user_id`, from memory once read (one `_meta` read). */
  links(now = this.core.clock.now()): Readonly<Record<string, RemoteLinkRecord>> {
    if (this.linksCache) return this.linksCache;
    this.core.ensureReady();
    return this.core.reserved("remoteLinks", { reads: 4 }, false, now, (sql) => this.readLinks(sql));
  }

  /** The links within a reservation the caller holds. */
  readLinks(sql: Sql): Record<string, RemoteLinkRecord> {
    this.linksCache ??= sql.metaJson(META_REMOTE_LINKS, (stored) => {
      const links: Record<string, RemoteLinkRecord> = {};
      for (const [userId, link] of Object.entries(stored as Record<string, unknown>)) {
        if (isPlainObject(link) && typeof link.server === "string") links[userId] = { server: link.server };
      }
      return links;
    }, {});
    return this.linksCache;
  }

  /** Adds a link to `_meta` `remote_links`, within the caller's transaction. */
  addLink(sql: Sql, userId: string, server: string): void {
    const links = { ...this.readLinks(sql), [userId]: { server } };
    if (Object.keys(links).length > MAX_LINKS) throw new StoreError("denied", `This server keeps at most ${MAX_LINKS} links; /remote revoke one first`);
    sql.writeMeta(META_REMOTE_LINKS, JSON.stringify(links));
    this.linksCache = links;
  }

  /** Forgets the links in memory, after a write elsewhere (a /purge of one). */
  forgetLinks(sql: Sql, removed: readonly string[]): void {
    const links = { ...this.readLinks(sql) };
    let changed = false;
    for (const userId of removed) {
      if (Object.hasOwn(links, userId)) {
        delete links[userId];
        changed = true;
      }
    }
    if (!changed) return;
    sql.writeMeta(META_REMOTE_LINKS, Object.keys(links).length ? JSON.stringify(links) : null);
    this.linksCache = links;
  }

  // ---- remote users ----

  /** The remote user of `server`'s exact ID `remoteId`, or undefined: one indexed read. */
  user(server: string, remoteId: string, now = this.core.clock.now()): RemoteUserRecord | undefined {
    this.core.ensureReady();
    return this.core.reserved("remoteUser", { reads: 4 }, false, now, (sql) => this.userIn(sql, server, remoteId));
  }

  /** user(), within a reservation the caller holds. */
  userIn(sql: Sql, server: string, remoteId: string): RemoteUserRecord | undefined {
    this.ensureTables(sql);
    const row = sql.rows<RawRemoteUserRow>("SELECT server, remote_id, user_id, via, peer_id FROM remote_users WHERE server = ? AND remote_id = ? LIMIT 1", server, remoteId)[0];
    return row ? userRecord(row) : undefined;
  }

  /**
   * Whether a remote user has `userId` ignoring ASCII case, within the
   * caller's reservation: one read of the index of the folded `user_id`s.
   * A plain one (remoteUserIdCandidates) is all ASCII.
   */
  foldedTaken(sql: Sql, userId: string): boolean {
    this.ensureTables(sql);
    return sql.rows("SELECT 1 FROM remote_users WHERE lower(user_id) = lower(?) LIMIT 1", userId).length > 0;
  }

  /** The remote user whose `user_id` here is `userId`, or undefined: one indexed read. */
  userById(userId: string, now = this.core.clock.now()): RemoteUserRecord | undefined {
    this.core.ensureReady();
    return this.core.reserved("remoteUserById", { reads: 4 }, false, now, (sql) => {
      this.ensureTables(sql);
      const row = sql.rows<RawRemoteUserRow>("SELECT server, remote_id, user_id, via, peer_id FROM remote_users WHERE user_id = ? LIMIT 1", userId)[0];
      return row ? userRecord(row) : undefined;
    });
  }

  /** The remote user whose `user_id` on the server it was copied from is `peerId` (a mirror's), or undefined. */
  userByPeer(server: string, peerId: string, now = this.core.clock.now()): RemoteUserRecord | undefined {
    this.core.ensureReady();
    return this.core.reserved("remoteUserByPeer", { reads: 8 }, false, now, (sql) => {
      this.ensureTables(sql);
      // By the partial index of peer IDs: few rows share one.
      const row = sql.rows<RawRemoteUserRow>(
        "SELECT server, remote_id, user_id, via, peer_id FROM remote_users WHERE peer_id = ? AND peer_id != '' AND (via = ? OR (via = '' AND server = ?)) LIMIT 1", peerId, server, server,
      )[0];
      return row ? userRecord(row) : undefined;
    });
  }

  /** Inserts a remote user's row, within the caller's transaction (SqliteStore.ensureRemoteUser). */
  insertUser(sql: Sql, user: RemoteUserRecord): void {
    this.ensureTables(sql);
    sql.exec("INSERT INTO remote_users (server, remote_id, user_id, via, peer_id) VALUES (?, ?, ?, ?, ?)", user.server, user.remoteId, user.userId, user.via ?? "", user.peerId ?? "");
  }

  /** Changes a remote user's `via` and `peer_id`, within the caller's transaction. */
  updateUser(sql: Sql, user: RemoteUserRecord): void {
    this.ensureTables(sql);
    sql.exec("UPDATE remote_users SET via = ?, peer_id = ? WHERE server = ? AND remote_id = ?", user.via ?? "", user.peerId ?? "", user.server, user.remoteId);
  }

  /** Notes a remote user's `user_id` on the server it was copied from (a mirror's), when it changed. */
  notePeer(user: RemoteUserRecord, peerId: string, now = this.core.clock.now()): void {
    if (user.peerId === peerId) return;
    this.core.reserved("remoteUserPeer", { reads: 4, writes: 4 }, false, now, (sql) => this.updateUser(sql, { ...user, peerId }));
  }

  // ---- how many remote users each owner has ----

  /** Whether `_meta` `remote_user_counts` is in memory already (readCounts). */
  countsKnown(): boolean {
    return this.countsCache !== undefined;
  }

  /**
   * The remote users of each owner (remoteOwner), within the caller's
   * transaction: from memory once read; absent, `count` counts them, and
   * that is stored.
   */
  readCounts(sql: Sql, count: () => Record<string, number>): Readonly<Record<string, number>> {
    if (this.countsCache) return this.countsCache;
    this.ensureTables(sql);
    let stored = sql.metaJson<Record<string, number> | undefined>(META_REMOTE_USER_COUNTS, (value) => {
      if (!isPlainObject(value)) return undefined;
      const counts: Record<string, number> = {};
      for (const [owner, n] of Object.entries(value)) if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) counts[owner] = n;
      return counts;
    }, undefined);
    if (!stored) {
      stored = count();
      sql.writeMeta(META_REMOTE_USER_COUNTS, JSON.stringify(stored));
    }
    this.countsCache = stored;
    return stored;
  }

  /** Adds `delta` to an owner's count, within the caller's transaction, once readCounts has read it. */
  addCount(sql: Sql, owner: string, delta: number): void {
    if (!this.countsCache || delta === 0) return;
    const counts = { ...this.countsCache };
    const next = (counts[owner] ?? 0) + delta;
    if (next > 0) counts[owner] = next;
    else delete counts[owner];
    sql.writeMeta(META_REMOTE_USER_COUNTS, JSON.stringify(counts));
    this.countsCache = counts;
  }

  /** The remote users of all owners together, from the counts read (readCounts). */
  static total(counts: Readonly<Record<string, number>>): number {
    return Object.values(counts).reduce((sum, n) => sum + n, 0);
  }

  /** Up to `limit` remote users of `owner` (remoteOwner), by the primary key and the index of `via`: their `user_id`s. */
  usersOf(sql: Sql, owner: string, limit: number): string[] {
    this.ensureTables(sql);
    return sql.rows<{ user_id: string }>(`SELECT user_id FROM remote_users WHERE ${REMOTE_OWNER_WHERE} LIMIT ?`, owner, owner, limit).map((row) => row.user_id);
  }

  /** The remote users of each owner, counted from `remote_users` (readCounts' first count): a read of every row. */
  countByOwner(sql: Sql): Record<string, number> {
    this.ensureTables(sql);
    const counts: Record<string, number> = {};
    for (const row of sql.rows<{ owner: string; count: number }>("SELECT CASE WHEN via != '' THEN via ELSE server END AS owner, COUNT(*) AS count FROM remote_users GROUP BY owner")) {
      counts[row.owner] = Number(row.count);
    }
    return counts;
  }

  /** The owners (remoteOwner) of the remote users among `userIds`, one each: by the `user_id` index. */
  ownersOf(sql: Sql, userIds: readonly string[]): string[] {
    this.ensureTables(sql);
    return sql.rows<{ server: string; via: string }>("SELECT server, via FROM remote_users WHERE user_id IN (SELECT value FROM json_each(?))", JSON.stringify(userIds))
      .map((row) => row.via || row.server);
  }

  /**
   * Up to `limit` remote users of `owner` (remoteOwner) who are members of
   * `roomId`: a read of the room's memberships, each remote one's
   * `remote_users` row by its `user_id` index.
   */
  ownerMembers(sql: Sql, owner: string, roomId: string, limit: number): string[] {
    this.ensureTables(sql);
    return sql.rows<{ user_id: string }>(
      `SELECT m.user_id FROM memberships m JOIN remote_users r ON r.user_id = m.user_id
       WHERE m.room_id = ? AND instr(m.user_id, '@') > 0 AND ${REMOTE_OWNER_WHERE} LIMIT ?`,
      roomId, owner, owner, limit,
    ).map((row) => row.user_id);
  }

  // ---- leaves of links still to finish ----

  /** The leaves of links still to finish (Federation.linkLeft), oldest first: one `_meta` read. */
  leaving(now = this.core.clock.now()): LinkLeave[] {
    this.core.ensureReady();
    return this.core.reserved("remoteLeaving", { reads: 4 }, false, now, (sql) => sql.metaJson(META_REMOTE_LEAVING, (stored) => Array.isArray(stored)
      ? stored.filter((entry): entry is LinkLeave => isPlainObject(entry) && typeof entry.link === "string" && typeof entry.room === "string" && typeof entry.log_id === "string")
      : [], [] as LinkLeave[]));
  }

  /**
   * Notes a link's leave still to finish, in place of an earlier one of the
   * same room, or with `done`, takes it out, unless a later leave of the
   * room replaced it: one `_meta` write when that changes them.
   */
  noteLeaving(leave: LinkLeave, done: boolean, now = this.core.clock.now()): void {
    const current = this.leaving(now);
    const same = (other: LinkLeave) => other.link === leave.link && other.room === leave.room;
    const noted = (other: LinkLeave) => same(other) && other.log_id === leave.log_id;
    const next = done ? current.filter((other) => !noted(other))
      : current.some(noted) ? current : [...current.filter((other) => !same(other)), { link: leave.link, room: leave.room, log_id: leave.log_id }];
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    this.core.reserved("remoteNoteLeaving", { reads: 4, writes: 4 }, false, now, (sql) => sql.writeMeta(META_REMOTE_LEAVING, next.length ? JSON.stringify(next) : null));
  }

  // ---- servers whose remote users are being removed ----

  /** The servers whose remote users are being removed (Federation.retire): one `_meta` read. */
  retiring(now = this.core.clock.now()): RetiringServer[] {
    this.core.ensureReady();
    return this.core.reserved("remoteRetiring", { reads: 4 }, false, now, (sql) => sql.metaJson(META_REMOTE_RETIRING, (stored) => Array.isArray(stored)
      ? stored.filter((entry): entry is RetiringServer => isPlainObject(entry) && typeof entry.server === "string" && (entry.revoked === undefined || entry.revoked === true))
      : [], [] as RetiringServer[]));
  }

  /**
   * Adds a server to those whose remote users are being removed, `revoked`
   * if a revoke asks (kept once noted), or with `done`, takes it out: one
   * `_meta` write when that changes them.
   */
  noteRetiring(server: string, done: boolean, now = this.core.clock.now(), revoked = false): void {
    const current = this.retiring(now);
    const entry: RetiringServer = { server, ...(revoked ? { revoked: true } : {}) };
    const next = done ? current.filter((other) => other.server !== server)
      : current.some((other) => other.server === server) ? current.map((other) => (other.server === server && revoked ? entry : other))
      : [...current, entry];
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    this.core.reserved("remoteNoteRetiring", { reads: 4, writes: 4 }, false, now, (sql) => sql.writeMeta(META_REMOTE_RETIRING, next.length ? JSON.stringify(next) : null));
  }

  // ---- removed remote users ----

  /** Whether another user removed `userId` from `roomId`, so its link's writes do not join it again: one read. */
  left(userId: string, roomId: string, now = this.core.clock.now()): boolean {
    this.core.ensureReady();
    return this.core.reserved("remoteLeft", { reads: 4 }, false, now, (sql) => {
      this.ensureTables(sql);
      return sql.rows("SELECT 1 FROM remote_left WHERE user_id = ? AND room_id = ? LIMIT 1", userId, roomId).length > 0;
    });
  }

  /**
   * A remote user's membership change, within the commit's transaction: a
   * join forgets a removal; a leave that another user made, other than the
   * server itself, is kept as one.
   */
  noteMembership(sql: Sql, input: { userId: string; roomId: string; join: boolean; removed: boolean }): void {
    this.ensureTables(sql);
    if (input.join) sql.exec("DELETE FROM remote_left WHERE user_id = ? AND room_id = ?", input.userId, input.roomId);
    else if (input.removed) sql.exec("INSERT OR IGNORE INTO remote_left (user_id, room_id) VALUES (?, ?)", input.userId, input.roomId);
  }

  // ---- copies ----

  /** The copy here of the original `originalId` copied from `server`, hidden or not, or undefined: one indexed read. */
  copyOf(server: string, originalId: string, now = this.core.clock.now()): { messageId: string; hidden: boolean; seen: number; reactionsSeen: number } | undefined {
    this.core.ensureReady();
    return this.core.reserved("remoteCopy", { reads: 4 }, false, now, (sql) => {
      this.ensureTables(sql);
      const row = sql.rows<{ message_id: string; hidden: number; seen: number; reactions_seen: number }>(
        "SELECT message_id, hidden, seen, reactions_seen FROM remote_copies WHERE server = ? AND original_id = ? LIMIT 1", server, originalId,
      )[0];
      return row ? { messageId: row.message_id, hidden: row.hidden !== 0, seen: row.seen, reactionsSeen: row.reactions_seen } : undefined;
    });
  }

  /** The original of a copy here, and whether it is hidden, or undefined for a message that is no copy: one read. */
  originalOf(messageId: string, now = this.core.clock.now()): { server: string; originalId: string; hidden: boolean } | undefined {
    this.core.ensureReady();
    return this.core.reserved("remoteOriginal", { reads: 4 }, false, now, (sql) => {
      this.ensureTables(sql);
      const row = sql.rows<{ server: string; original_id: string; hidden: number }>("SELECT server, original_id, hidden FROM remote_copies WHERE message_id = ? LIMIT 1", messageId)[0];
      return row ? { server: row.server, originalId: row.original_id, hidden: row.hidden !== 0 } : undefined;
    });
  }

  /** Notes a copy as its owner's snapshot at `seen` made it or, with `saved`, changed it, within the commit's transaction. */
  noteCopy(sql: Sql, messageId: string, copy: { server: string; message_id: string; seen?: number }, saved: boolean): void {
    this.ensureTables(sql);
    if (!saved) sql.exec("INSERT OR IGNORE INTO remote_copies (message_id, server, original_id, seen) VALUES (?, ?, ?, ?)", messageId, copy.server, copy.message_id, copy.seen ?? 0);
    else if (copy.seen !== undefined) sql.exec("UPDATE remote_copies SET seen = ? WHERE message_id = ?", copy.seen, messageId);
  }

  /** Notes that a copy took its owner's snapshot, or with `reactions` its reactions record, of `logId`, where no commit of the copy's does (noteCopy). */
  noteSeen(messageId: string, logId: number, reactions = false, now = this.core.clock.now()): void {
    this.core.reserved("remoteSeen", { reads: 4, writes: 4 }, false, now, (sql) => {
      this.ensureTables(sql);
      sql.exec(`UPDATE remote_copies SET ${reactions ? "reactions_seen" : "seen"} = ? WHERE message_id = ?`, logId, messageId);
    });
  }

  /**
   * Forgets a copy whose current state history retention discarded, within
   * the cleanup's transaction (SqliteStore.runCleanup): one keyed delete,
   * which finds no row for a message that is no copy. Like any message
   * here, the copy can no longer be saved, deleted, reacted to or replied
   * to; the owner's later snapshot of its original makes a new copy.
   */
  forgetCopy(sql: Sql, messageId: string): void {
    this.ensureTables(sql);
    sql.exec("DELETE FROM remote_copies WHERE message_id = ?", messageId);
    sql.exec("DELETE FROM remote_copy_embeds WHERE message_id = ?", messageId);
  }

  /** A copy's embeds by the owner's `embed_id`, as this server's `embed_id`s, within the commit's transaction: one keyed read. */
  copyEmbedIds(sql: Sql, messageId: string): Record<string, string> {
    this.ensureTables(sql);
    const row = sql.rows<{ embeds_json: string }>("SELECT embeds_json FROM remote_copy_embeds WHERE message_id = ? LIMIT 1", messageId)[0];
    const stored = row ? parseJson<unknown>(row.embeds_json, {}) : {};
    const ids: Record<string, string> = {};
    if (isPlainObject(stored)) for (const [owner, own] of Object.entries(stored)) if (typeof own === "string") ids[owner] = own;
    return ids;
  }

  /** Keeps a copy's embeds by the owner's `embed_id` (copyEmbedIds), within the commit's transaction; none removes its row. */
  noteCopyEmbeds(sql: Sql, messageId: string, ids: Record<string, string>): void {
    this.ensureTables(sql);
    if (Object.keys(ids).length) sql.exec("INSERT OR REPLACE INTO remote_copy_embeds (message_id, embeds_json) VALUES (?, ?)", messageId, JSON.stringify(ids));
    else sql.exec("DELETE FROM remote_copy_embeds WHERE message_id = ?", messageId);
  }

  /** Hides a copy here (an admin's or a moderator's delete): the owner's later snapshots leave it deleted. */
  hide(messageId: string, now = this.core.clock.now()): void {
    this.core.reserved("remoteHide", { reads: 4, writes: 4 }, false, now, (sql) => {
      this.ensureTables(sql);
      sql.exec("UPDATE remote_copies SET hidden = 1 WHERE message_id = ?", messageId);
    });
  }

  /** A retained message's room now, its author, whether it is deleted, its body and the message it replies to, whoever may see it, or undefined: one lookup. */
  message(messageId: string, now = this.core.clock.now()): { roomId: string; authorId: string; deleted: boolean; body?: Record<string, unknown>; replyTo?: string } | undefined {
    this.core.ensureReady();
    return this.core.reserved("remoteMessage", { reads: 8 }, false, now, (sql) => {
      const row = sql.currentMessage(messageId, sql.logState().history_floor);
      if (!row) return undefined;
      const snapshot = parseJson<{ deleted?: unknown; body?: unknown; reply_to?: { message_id?: unknown } }>(row.snapshot_json, {});
      const body = snapshot.body !== null && typeof snapshot.body === "object" && !Array.isArray(snapshot.body) ? snapshot.body as Record<string, unknown> : undefined;
      const replyTo = snapshot.reply_to?.message_id;
      return { roomId: row.room_id, authorId: row.author_id, deleted: snapshot.deleted === true, ...(body ? { body } : {}), ...(typeof replyTo === "string" ? { replyTo } : {}) };
    });
  }

  // ---- rooms ----

  /** The threads of `parentId`: a scan of the threads, at most the thread cap. */
  threadsOf(parentId: string, now = this.core.clock.now()): string[] {
    this.core.ensureReady();
    const cap = this.core.config.maxThreads + 1;
    return this.core.reserved("remoteThreads", { reads: 8 + 2 * cap }, false, now, (sql) => sql.rows<{ room_id: string }>(
      `SELECT room_id FROM rooms WHERE ${roomKind(1)} AND parent_room_id = ? LIMIT ?`, parentId, cap,
    ).map((row) => row.room_id));
  }

  /** The live threads that remote users of `authority` made here (a link's thread cap): a scan of the threads. */
  threadsMadeBy(authority: string, now = this.core.clock.now()): number {
    this.core.ensureReady();
    const cap = this.core.config.maxThreads + 1;
    return this.core.reserved("remoteThreadCount", { reads: 8 + 2 * cap }, false, now, (sql) => sql.rows<{ count: number }>(
      `SELECT COUNT(*) AS count FROM rooms WHERE ${PUBLIC_ROOMS} AND ${roomKind(1)} AND substr(json_extract(fields_json, '$.creator_id'), -?) = ?`,
      authority.length + 1, `@${authority}`,
    )[0]?.count ?? 0);
  }

  // ---- what this server mirrors ----

  /** What this server mirrors, from memory once read: a copy to change and pass to setMirror. */
  mirror(now = this.core.clock.now()): MirrorState {
    if (!this.mirrorCache) {
      this.core.ensureReady();
      this.mirrorCache = this.core.reserved("remoteMirror", { reads: 4 }, false, now, (sql) => sql.metaJson(META_REMOTE_MIRROR, (stored) => {
        const value = stored as Partial<MirrorState>;
        if (!Array.isArray(value.rooms) || !isPlainObject(value.servers)) return undefined;
        for (const entry of Object.values(value.servers as MirrorState["servers"]) as Array<MirrorServer & { renames?: string[] }>) {
          // Names yet to send had a list of their own once: they join the queue.
          for (const user_id of entry.renames ?? []) (entry.memberships ??= []).push({ user_id, id: queuedChangeId({ user_id }, 0) });
          delete entry.renames;
        }
        return value as MirrorState;
      }, { rooms: [], servers: {} }));
    }
    return clone(this.mirrorCache);
  }

  /** Saves what this server mirrors: one `_meta` write. */
  setMirror(state: MirrorState, now = this.core.clock.now()): void {
    this.core.ensureReady();
    this.core.reserved("remoteSetMirror", { reads: 4, writes: 4 }, false, now, (sql) => {
      sql.writeMeta(META_REMOTE_MIRROR, JSON.stringify(state));
      this.mirrorCache = clone(state);
    });
  }
}

/** A user's `ext.remote` from its identity row's `ext_json`, when it has one the server set. */
export function storedRemote(extJson: string | null | undefined): Record<string, unknown> | undefined {
  if (!extJson) return undefined;
  const ext = parseJson<unknown>(extJson, null);
  const remote = isPlainObject(ext) ? ext.remote : undefined;
  return isPlainObject(remote) && typeof remote.server === "string" ? clone(remote) : undefined;
}
