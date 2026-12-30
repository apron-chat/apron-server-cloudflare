/** The data the store's parts take and return, and the host interfaces it runs over (internal: src/store/index.ts exports the public ones). */

import type { LiveKind } from "../live-text";
import type { ChatRecord, HistoryQuery } from "../history/records";
import type { MembershipRecord, ReactionsRecord } from "./rows";
import type { StatusChoice } from "../presence";
import type { RoomMute } from "../domain";
import type { CleanName } from "../content/user";
import type { PrincipalKey } from "../principals";

export type Tier = "anonymous" | "registered";

export interface SqlCursorLike<T = Record<string, unknown>> {
  toArray?: () => T[];
  one?: () => T;
  raw?: () => unknown[];
  rowsRead?: number;
  rowsWritten?: number;
  [Symbol.iterator]?: () => Iterator<T>;
}

export interface SqlStorageLike {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursorLike<T>;
}

interface DurableStorageLike {
  sql: SqlStorageLike;
  transactionSync?: <T>(closure: () => T) => T;
  setAlarm?: (time: number | Date) => Promise<void>;
  deleteAll?: () => Promise<void>;
  getAlarm?: () => Promise<number | null>;
}

export interface DurableStateLike {
  storage: DurableStorageLike;
}

export type DurableSqlStorageLike = DurableStorageLike;

export interface StoreClock {
  now(): number;
}

/**
 * A live text that is open (protocol §4.8.3): waiting for its `PUT`
 * (`pending`) or streaming (`live`). All of them are one `_meta` row
 * (META_LIVE_TEXTS), at most twice `concurrent` entries (startLiveText); the bytes themselves are
 * only in the object's memory while they stream.
 */
export interface LiveEntry {
  /** The write key its `write_url` signs: `l/<128 random bits>`. */
  key: string;
  /** The random segment of its `url`, `<publicOrigin>/live/<id>`. */
  id: string;
  kind: LiveKind;
  /** Who started it: the author of its message. */
  owner: string;
  /** The IP key it was started from. */
  ip: string;
  state: "pending" | "live";
  /** Until when its `write_url` may start the write. */
  writeExpiresMs: number;
  /** How long it may stream from its `PUT`: by the owner's role. */
  maxMs: number;
  /** What it keeps: a terminal's last bytes, or the bytes an append may add. */
  limit: number;
  /** When its `PUT` arrived. */
  startedMs?: number;
  embedId: string;
  /** Its message; absent until a command's write arrives and posts it. */
  messageId?: string;
  /** A command's message, posted when the write arrives (`/embed-terminal`, `/embed-append`). */
  post?: { roomId: string; title?: string; text?: string; replyTo?: string; identity: Identity };
}

/** What a finished live text published, if anything. */
/**
 * A history page that reaches below the hot floor (Store.historyAcrossTiers):
 * what it needs of the tiers below (HistoryChain.read), and the page
 * their records complete.
 */
export interface PendingHistory {
  below: HistoryQuery;
  assemble(rows: readonly ChatRecord[]): StoreHistoryResult;
}

/** Whether a history result still needs the tiers below. */
export function isPendingHistory(result: StoreHistoryResult | PendingHistory): result is PendingHistory {
  return "below" in result && "assemble" in result;
}

export interface LiveFinish {
  broadcasts: Broadcast[];
  /** The entry that ended, if it was still open. */
  entry?: LiveEntry;
  /** Whether the snapshot refers to the output the runtime stored in R2 (TerminalStored); if not, the runtime deletes it. */
  stored?: boolean;
}

/**
 * A finished terminal's output the runtime wrote to R2 before finishing it
 * (finishLiveText): its key (`f/<id>`, kept like an attached file) and the
 * output it holds, terminalOutput of what the text kept.
 */
export interface TerminalStored {
  key: string;
  output: string;
}

/**
 * The server's `title`, `description` and `avatar` (§3.1) as admins set them
 * with `/server`, each absent while its deployment variable applies.
 */
export interface StoredServerMetadata {
  title?: string;
  description?: string;
  avatar?: string;
}

/** One custom emoji in the catalog (extension `ext:emoji`), as published. */
export interface EmojiEntry {
  url: string;
  width?: number;
  height?: number;
}

/** A catalog edit: a finished `/emoji add` write, or `/emoji remove`. */
export type EmojiEdit = { add: UploadWrite } | { remove: string };

/**
 * The catalog an emoji edit leads to, worked out before anything changes
 * (emojiDraft): its JSON, exactly as published, and the R2 key the caller
 * writes it to before commitEmoji, or null for an empty catalog, which is
 * not published.
 */
export interface EmojiDraft {
  edit: EmojiEdit;
  json: string;
  key: string | null;
  entries: Record<string, EmojiEntry>;
}

/** What finishUpload did: the snapshot to broadcast, or the avatar set, and R2 objects to delete. */
export interface UploadFinish {
  accepted: boolean;
  broadcasts: Broadcast[];
  avatar?: { userId: string; url: string };
  /** The server's new avatar URL (`/server avatar`). */
  serverAvatar?: string;
  deletedUploads: string[];
}

/** A finished write, as the Worker saw it. */
export interface UploadWrite {
  key: string;
  ok: boolean;
  bytes?: number;
  contentType?: string;
  width?: number;
  height?: number;
}

export interface Identity {
  user_id: string;
  name?: CleanName;
  tier?: Tier;
  /** A recorded remote user's or link's `ext.remote` (extension `ext:remote`), which the server sets. */
  ext?: Record<string, unknown>;
}

/** A flat, self-describing message snapshot (protocol §3.5). */
export interface MessageSnapshot {
  message_id: string;
  log_id: string;
  room_id: string;
  from: Identity;
  body?: Record<string, unknown>;
  reply_to?: { message_id: string };
  deleted?: boolean;
  ext?: Record<string, unknown>;
  /** The previous snapshot's log_id (section 2); absent on creation. */
  prev_log_id?: string;
  /** The previous snapshot's room, when a move changed it (section 2). */
  prev_room_id?: string;
}

/** A room record plus this server's delivery fields (protocol §4.2). */
export interface RoomRecord {
  room_id: string;
  log_id: string;
  parent_room_id?: string;
  /** Present on a private room only (§4.2.4, PRIVATE_ROOM_PREFIX). */
  private?: true;
  title?: string;
  /** What the room is about, CommonMark by convention (§4.2). */
  description?: string;
  ext?: Record<string, unknown>;
  latest_log_id: string;
  history_log_id: string | null;
}

/**
 * What a move of an account to another `user_id` left (Store.moveIdentities):
 * the profile `to` has now (`from`'s after a rename, `to`'s own after a
 * merge), its rooms, and for a merge the rooms `to` joined by it and what
 * `from` was; and the R2 objects of the uploads it released (`from`'s
 * unfinished avatars), which the caller deletes.
 */
export interface MovedIdentity {
  name: CleanName;
  avatar?: string;
  ext?: Record<string, unknown>;
  rooms: string[];
  roles: string[];
  merged: boolean;
  gained: string[];
  fromName: CleanName;
  fromRoles: string[];
  deletedUploads: string[];
}

/**
 * A committed record, in log order, ready to deliver as a notification to the
 * members of `rooms`: its room, and for a move both rooms (§3.4, §4.3.1).
 */
export interface Broadcast {
  /** A membership record is delivered in `room_update` `memberships` (§4.2.3), not as its own notification. */
  method: "message" | "reactions" | "membership";
  params: Record<string, unknown>;
  rooms: string[];
}

export type MutationMethod = "message" | "room_set" | "reactions" | "me";

export interface StoreMutationInput {
  userId: string;
  tier?: Tier;
  ipKey: string;
  requestId?: string;
  method?: MutationMethod | string;
  now?: number;
  /** The complete request parameters; saves replace every client field. */
  params: Record<string, unknown>;
  identity: Identity;
  digest?: string;
  /** An operator alert the server posts itself (Store.alert): no posting limits or storage high-water apply. */
  system?: boolean;
  /** What extension `ext:remote` sets (src/remote/), which the server alone writes; StoreRemoteInput. */
  remote?: StoreRemoteInput;
  /**
   * The message `params.reply_to` names, where it has left this SQLite for a tier below and the runtime found it
   * there as `history` serves it (Messages.needsOlderReference): accepted as a reference that the head alone would
   * refuse.
   */
  olderReference?: OlderReference;
}

/**
 * What a write of extension `ext:remote` (src/remote/) has the store set:
 * the server's `ext.remote` on the user objects it records, on a message,
 * and on a room, whatever a request's `ext` says.
 */
export interface StoreRemoteInput {
  /** The author's `ext.remote` (a remote user's or a link's), which its recorded user objects carry. */
  user?: Record<string, unknown>;
  /** The message's `ext.remote`, on each snapshot the write makes. */
  message?: Record<string, unknown>;
  /** A room_set: the room's `ext.remote`, in place of the stored one; null removes it. */
  room?: Record<string, unknown> | null;
  /** A link's act as a remote user: the link's `user_id`, whose own bucket stands for the IP's, at the trusted limits. */
  link?: string;
  /**
   * A mirror's copy (with `system`): written where its room is, whoever may
   * see it; a reactions set leaves out the custom emoji this server lacks;
   * and a copy notes its original (`server`, `message_id`), and the
   * `log_id` of the original's snapshot it now has (`seen`).
   */
  copy?: { server: string; message_id: string; seen?: number };
}

/**
 * A message found below the hot floor for a reference to it (Messages.needsOlderReference): its ID, the room its
 * creation was logged in (a message never moves into or out of a private room, so this says whether one holds it)
 * and its author, for waking them (protocol §4.9 `replies`).
 */
export interface OlderReference {
  message_id: string;
  room_id: string;
  author_id: string;
}

/** A post's `reply_to` the runtime may look up below the hot floor (Messages.needsOlderReference). */
export interface OlderReferenceQuery {
  /** The message `reply_to` names. */
  messageId: string;
  /** Who posts, from where: a lookup below is charged to their history limits. */
  userId: string;
  ipKey: string;
  /** A guest never looks below: replying past the hot floor is for accounts (a policy, not what a guest may read). */
  guest: boolean;
  /** The message a save edits (`params.message_id`): a `reply_to` it resubmits unchanged needs no lookup. */
  editing?: string;
  /** The post's request ID: a retry of one accepted needs no lookup. */
  requestId?: string;
  now?: number;
}

export interface StoreMutationResult {
  result: Record<string, unknown>;
  /** Records committed by this operation, in ascending log order. */
  broadcasts: Broadcast[];
  /** The saved message snapshot, for message operations. */
  message?: MessageSnapshot;
  /** The saved room record, for `room_set`. */
  room?: RoomRecord;
  /** Uploads this operation started; their `write_url`s go in the result (§4.8.3). */
  uploads?: PendingUpload[];
  /** R2 objects to delete: uploads whose embed or message this operation removed. */
  deletedUploads?: string[];
  /** Live texts this operation started (§4.8.3); their `write_url`s go in the result. */
  liveStarted?: LiveEntry[];
  /** Live texts this operation ended by removing their embed or message (§4.8.3, `edit`), by write key. */
  liveEnded?: string[];
  /** Whether `room_set` created the room, which joins its creator (§4.2.4). */
  created?: boolean;
  /** The creator's logged membership, for a registered creator (§4.2.4). */
  membership?: Broadcast;
  /** An accepted retry: the original result, with no new records. */
  deduplicated?: boolean;
  /** For `me`: the user's `ext` after the write, and the keys it changed (§4.13). */
  profile?: { ext?: Record<string, unknown>; changed?: Record<string, unknown> };
  /**
   * For `reactions` that changed the user's set (§4.7): its record, and the
   * set before it as kept (an expired one is none), so the push trigger
   * `reactions` tells what the change added or removed, and the message's
   * author, so it tells whose message it is (ext:push_filters).
   */
  reactions?: { record: ReactionsRecord; before: string[]; author: string };
}

/** A history page (§4.3): each array is omitted when empty, and the bounds with it. */
export interface StoreHistoryResult {
  rooms?: RoomRecord[];
  messages?: MessageSnapshot[];
  reactions?: ReactionsRecord[];
  memberships?: MembershipRecord[];
  first_log_id?: string;
  last_log_id?: string;
  more: boolean;
  latest_log_id: string;
  history_log_id: string | null;
}

/** What overruns have set off (META_ACCOUNTING_GUARD). */
export interface AccountingGuard {
  day: string;
  /** Overruns this UTC day. */
  overruns: number;
  /** Open breakers: operation name to when it closes. */
  breakers: Record<string, number>;
  /** Each operation's overruns within BREAKER_WINDOW_MS, oldest first. */
  recent: Record<string, number[]>;
}

/** An overrun, as the runtime is told of it (Store.onOverrun). */
export interface OverrunNotice {
  operation: string;
  message: string;
  principals: readonly PrincipalKey[];
  maintenance: boolean;
  /** The day's first overrun. */
  firstToday: boolean;
  /** It opened its operation's breaker. */
  breaker: boolean;
  /** Its excess passed a hundredth of a day's SQL ceilings, which opens the breaker at once. */
  huge: boolean;
  /** An essential operation (BREAKER_ALERT_ONLY): no breaker, the admins are told instead. */
  essential: boolean;
}

/**
 * A user's stored `status` state (protocol §4.5), read once at sign-in:
 * the `status` they chose with `me`, until when their unscoped mute lasts
 * (absent when not muted), and their room mutes in effect, in `room_id`
 * order. Their `seen` (§4.5.2) comes with the identity row the sign-in
 * reads anyway (getIdentity), not from here.
 */
export interface StatusInputRecord {
  choice: StatusChoice;
  muteUntil?: number;
  roomMutes: RoomMute[];
  /** The read zeroed the user's `unread` (protocol §4.9.3), which held a count: a change the trigger `unread` selects. */
  unreadZeroed?: true;
}

/** A user a message may wake, and why: a bitmask of WAKE_SCOPES. */
export interface PushCandidate {
  userId: string;
  reasons: number;
}

/**
 * A user's Web Push registration (protocol §4.9, kind `webpush`): its
 * endpoint, the browser's keys, and the client's `push_id`, which every push
 * to it carries. A registration is the user's: two users may register the
 * same endpoint.
 */
export interface PushSubscriptionRecord {
  url: string;
  userId: string;
  p256dh: string;
  auth: string;
  pushId?: string;
  /** Why its latest push failed, while it is `failing` (protocol §4.9.1). */
  failure?: string;
}

/** A Web Push registration's state, as push_register returns it (protocol §4.9.1). */
export type PushRegistrationState = { state: "on" } | { state: "failing"; reason: string };

/**
 * A registration a wake claimed, with the scopes it is pushed for: what it
 * wakes for among why its user qualified (0 for a registration only its
 * trigger `unread` selects, which is pushed the count without the message,
 * protocol §4.9.3), its user's `unread` count when the push carries one,
 * and `counted` when the claim counted that up.
 */
export type ClaimedPush = PushSubscriptionRecord & { reasons: number; unread?: number; counted?: true };

/**
 * What a claim of pushes for a change of a user's unread count that is not
 * a message's took (Store.claimUnreadPushes): the registrations with the
 * trigger `unread` (protocol §4.9.2), whether the user holds any (`holds`,
 * whatever PUSH_HOSTS allows), the count they carry, and how many of the
 * rounds asked for are charged (each a push to every one of them; fewer
 * once an allowance is spent).
 */
export interface UnreadPushClaim {
  subscriptions: PushSubscriptionRecord[];
  holds: boolean;
  unread: number;
  rounds: number;
  /** The UTC day (the store's, `YYYY-MM-DD`) the rounds were charged to, where it read the counters. */
  day?: string;
  /** Whole rounds to these registrations still claimable that day, after these (0: spent). */
  left?: number;
}

/** What a room_set's total check saw (Store.takeRoomNotesCheck). */
export interface RoomNotesCheck {
  /** What rooms hold past roomMetadataMinBytes, together: with the save, or on a refusal as they are. */
  total: number;
  /** The save was refused: the total was past roomMetadataTotalBytes. */
  full?: true;
  /** On a refusal, the public rooms holding the most past the minimum. */
  rooms?: Array<{ room_id: string; title?: string; bytes: number }>;
}

/** An upload waiting for its write (protocol §4.8.3): what its `write_url` signs. */
export interface PendingUpload {
  /** The R2 object key: `f/<id>` for an attached file, `a/<id>` for an avatar, `e/<id>` for a custom emoji or the server's avatar. */
  key: string;
  purpose: UploadPurpose;
  embedId: string;
  maxBytes: number;
  writeExpiresMs: number;
}

/**
 * What an upload is for: an attached `file`, a user's `avatar`, a custom
 * `emoji`, or the server's own avatar (`server`, `/server avatar`).
 */
export type UploadPurpose = "file" | "avatar" | "emoji" | "server";

export interface StoreHistoryQuery {
  /** One room's log (§4.3.1); omitted, the log of `roomIds`. */
  roomId?: string;
  /**
   * Without `roomId`, the log of these rooms together (§4.3): the rooms whose
   * deliveries the requesting connection receives. Unknown ones, and private
   * ones the requester is not in, are left out. Omitted, the default room.
   */
  roomIds?: readonly string[];
  after?: string | bigint;
  before?: string | bigint;
  limit?: number;
  now?: number;
  /** Request identity for history quota accounting. */
  userId?: string;
  ipKey?: string;
  /**
   * A guest: charged to its address alone, which bounds every guest there,
   * so a crowd of guests writes no limiter row each.
   */
  guest?: boolean;
  maxBytes?: number;
}

export interface StoreCleanupResult {
  /** The internal server-wide retention floor F after this run. */
  history_floor: string;
  /** F before this run; rooms' history_log_id changed when these differ. */
  previous_floor: string;
  /** The server-wide log head. */
  latest_id: string;
  deleted_records: number;
  deleted_messages: number;
  deleted_reactions: number;
  /** Membership rows of removed thread rooms purged by this run. */
  deleted_memberships: number;
  deleted_requests: number;
  deleted_limiters: number;
  /** Thread rooms whose entire log expired; announce them as removed. */
  removed_rooms: string[];
  next_due_ms: number;
  did_work: boolean;
}

/**
 * A registered room member as listings carry it, with the `status` they
 * chose and their `seen` (absent when none is recorded) when asked for.
 */
export interface RoomMember {
  user_id: string;
  name: CleanName;
  avatar?: string;
  roles: string[];
  ext?: Record<string, unknown>;
  choice?: StatusChoice;
  seen?: number;
}

/**
 * A dormant member of a room as `/users dormant` lists it (Store.dormantMembers):
 * since when it is dormant, its last activity (creation, a sign-in or
 * profile change, or its last departure: what dormancy reads), and the
 * credentials it signs in with, by id, oldest first.
 */
export interface DormantMember {
  user_id: string;
  name: CleanName;
  dormant_ms: number;
  active_ms: number;
  credential_ids: string[];
}

/** What a message's wake claimed (Store.claimPushes). */
export interface PushClaim {
  subscriptions: ClaimedPush[];
  /** Subscriptions left out by the daily server or sender allowance. */
  skipped: number;
}

/** A `user_id` change told again (Accounts.renamedSince): the old id, and the one it stands for now, or null where that account is gone. */
export interface UserIdChange {
  from: string;
  to: string | null;
}

/**
 * What a client resuming from a log position is told again
 * (Accounts.changesSince): the ids removed, the `user_id` changes, and in
 * lobby mode guests' changes into accounts, each newest first.
 */
export interface ChangesSince {
  removed: string[];
  renamed: UserIdChange[];
  guests: UserIdChange[];
}

/** Why a room cannot be the lobby (Rooms.lobbyRefusal): its kind, and the words that say so. */
export interface LobbyRefusal {
  reason: "room" | "limit" | "shared" | "mirror";
  message: string;
}
