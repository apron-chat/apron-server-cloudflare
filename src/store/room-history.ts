/*
 * Per-room history settings (`/room limit`, `/room clear`): what is kept
 * in `_meta` (META_ROOM_HISTORY), read and decoded here, without SQL.
 *
 * A setting belongs to a top-level room and covers its threads with it:
 * one group, one count, one floor.
 *
 * - `limit` and `since`: from `since` on, the group keeps about its newest
 *   `limit` records. Its records are then never copied to the tiers below
 *   or into backups, and the hot log's budget (historyHotRecords) grows by
 *   the limit, so other rooms keep their share. Set a cleanup interval
 *   ahead, so `/room limit off` before then undoes it.
 * - `floor`: the group's history starts there. Its records below it are
 *   hidden at once, in every tier, and deleted from this SQLite in
 *   batches (SqliteStore.trimRoomHistory). Never lowered, so a room's
 *   `history_log_id` never goes back (section 9), and kept when the limit
 *   is turned off, until the server-wide floor passes it.
 */

/** One top-level room's setting: a limit from `since` on, a floor, or both. */
export interface RoomHistorySetting {
  limit?: number;
  since?: number;
  floor?: number;
}

/** Every room's setting, by top-level room ID. */
export type RoomHistorySettings = Record<string, RoomHistorySetting>;

/** The most rooms with a setting: the record is one `_meta` row, read whole. */
export const MAX_ROOM_HISTORY_SETTINGS = 32;

/**
 * `/room clear` jobs the tiers below have yet to finish: the rooms (a
 * top-level room and the threads it had) whose records below `below` go
 * from each tier. Jobs are few, one a clear.
 */
export interface RoomClearJob {
  rooms: string[];
  below: number;
}

/** At most this many clears wait for the tiers below at once. */
export const MAX_ROOM_CLEAR_JOBS = 8;

const wholeNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The stored settings, dropping anything malformed. */
export function decodeRoomHistory(value: unknown): RoomHistorySettings | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const settings: RoomHistorySettings = {};
  for (const [roomId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!roomId || raw === null || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const setting: RoomHistorySetting = {};
    if (wholeNumber(entry.limit) && wholeNumber(entry.since)) {
      setting.limit = entry.limit;
      setting.since = entry.since;
    }
    if (wholeNumber(entry.floor)) setting.floor = entry.floor;
    if (setting.limit !== undefined || setting.floor !== undefined) settings[roomId] = setting;
  }
  return settings;
}

/** The stored clear jobs, dropping anything malformed. */
export function decodeRoomClears(value: unknown): RoomClearJob[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((raw) => {
    if (raw === null || typeof raw !== "object") return [];
    const entry = raw as Record<string, unknown>;
    const rooms = Array.isArray(entry.rooms) ? entry.rooms.filter((room): room is string => typeof room === "string" && room.length > 0) : [];
    return rooms.length && wholeNumber(entry.below) ? [{ rooms, below: entry.below }] : [];
  });
}

/** The rooms whose limit applies at `now`, with it. */
export function activeLimits(settings: RoomHistorySettings, now: number): Map<string, number> {
  const active = new Map<string, number>();
  for (const [roomId, setting] of Object.entries(settings)) {
    if (setting.limit !== undefined && setting.since !== undefined && setting.since <= now) active.set(roomId, setting.limit);
  }
  return active;
}

/** Every limit set, applying yet or not: what the hot log's budget must hold room for. */
export function limitTotal(settings: RoomHistorySettings): number {
  let total = 0;
  for (const setting of Object.values(settings)) total += setting.limit ?? 0;
  return total;
}

/**
 * The most records the hot log may be asked to keep: those records, each a
 * largest snapshot, twice that for their indexes and state rows, must fit
 * under the watermark that resumes posting (the deployment's check on
 * historyHotRecords, src/config.ts). Limits together may take what the
 * deployment's own count leaves of it.
 */
export function hotRecordsCeiling(config: { maxSnapshotBytes: number; storageLowWaterBytes: number }): number {
  if (config.maxSnapshotBytes <= 0) return 0;
  return Math.floor(config.storageLowWaterBytes / (config.maxSnapshotBytes * 2));
}

/** A setting's group floor, 0 without one. */
export function settingFloor(settings: RoomHistorySettings, roomId: string): number {
  return settings[roomId]?.floor ?? 0;
}

/** What one call of limited rooms' trim did (SqliteStore.trimRoomHistory). */
export interface RoomTrimResult {
  did_work: boolean;
  /** More is due shortly: the runtime's alarm comes back for it. */
  more: boolean;
  /** Threads whose whole log went: gone from the rooms table, as cleanup's are. */
  removed_rooms: string[];
  /** Rooms whose `history_log_id` moved: their members get a new room record. */
  changed_rooms: string[];
  /** Upload keys released with the messages that went: their R2 objects go too. */
  deleted_uploads: string[];
  /** `/room clear` jobs the tiers below have yet to finish (RoomClearJob), as found. */
  clear_jobs: number;
}

/** What `/room clear` without a room ID shows: what the hot log holds of the room and its threads. */
export interface RoomClearPreview {
  records: number;
  threads: number;
  /** The count stopped at its cap: there are at least `records`. */
  capped: boolean;
}
