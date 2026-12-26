/*
 * The cold tier: the oldest history, kept as large chunks of the whole log
 * (every room's records over a stretch of log IDs, chunks.ts) in a
 * BlobStore, listed in a ChunkIndex the caller owns.
 *
 * - Appending: a copy brings a chunk's worth at once (`appendBatch`), and
 *   becomes one chunk, keyed by its first log ID. A copy retried over the
 *   same stretch rewrites the same key. A range is split at the chunks
 *   already listed: what falls inside one is merged into it, the new
 *   records winning (INSERT OR REPLACE), split in place past a chunk's
 *   worth; what falls between them becomes new chunks. Chunks never
 *   overlap, and an append holds one listed chunk in memory at a time.
 * - Reading: chunks are ordered and do not overlap, so a page reads the
 *   chunks over its window that hold one of its rooms, in page order, until
 *   it is full. A few decoded chunks are cached, as a page often reads the
 *   one the last page read.
 * - Retention and trimming: by whole chunks, by count, bytes and age (a
 *   chunk's time is its last log ID: log IDs are commit times). A floor that
 *   cuts a chunk (one set from above) rewrites it without what is below.
 * - /purge and /rename: not taken (no HistoryTier.rewrite). Chunks are
 *   written once and only trimmed; its link acknowledges rewrites, so what
 *   a chunk holds keeps what a /purge or /rename changed above it (chain.ts).
 * - `/room clear` (dropRooms): the chunks holding a cleared room's records
 *   are rewritten without them, each in its own stretch under its own key.
 *
 * It depends on nothing but its BlobStore, ChunkIndex, codec chain and
 * clock: what the codecs do to the bytes, and where the index is kept, are
 * the caller's. It assumes one writer (the Durable Object).
 */

import type { ArchiveCodec, ArchiveHeader } from "@apron/archive";
import { type ChatRecord, type Clock, type HistoryQuery, type RecordRange, type Retention, type TierStats, limitByLogId, thresholdCount, toRange } from "../records";
import type { BlobStore } from "../storage/store";
import type { FloorContext, HistoryTier } from "../tier";
import { type ChunkIndex, type ChunkRef, chunkKey, chunkRef, readChunk, uniqueRecords, writeChunk } from "./chunks";

/** Log IDs a chunk holds, as a copy brings them (appendBatch). */
const CHUNK_LOG_IDS = 10_000;
/** Decoded chunks kept in memory. */
const CACHED_CHUNKS = 2;

export interface ColdTierOptions {
	name: string;
	store: BlobStore;
	index: ChunkIndex;
	/** The codec chain chunks are stored through; opaque here. */
	codecs: readonly ArchiveCodec[];
	/** Key prefix, such as `history/<server>/`. */
	prefix: string;
	clock: Clock;
	/** Each chunk's header (`server` and the like); `apron_archive` and `exported_at` are set here. */
	header?: Partial<ArchiveHeader>;
	/** Log IDs a chunk holds (default 10,000). */
	chunkLogIds?: number;
	/** Decoded chunks kept in memory (default 2; 0 for none). */
	cachedChunks?: number;
}

export class ColdHistoryTier implements HistoryTier {
	readonly name: string;
	readonly appendBatch: number;
	private readonly store: BlobStore;
	private readonly index: ChunkIndex;
	private readonly codecs: readonly ArchiveCodec[];
	private readonly prefix: string;
	private readonly clock: Clock;
	private readonly header: Partial<ArchiveHeader>;
	private readonly cacheSize: number;
	/** Decoded chunks by key, least recently used first. */
	private readonly cache = new Map<string, ChatRecord[]>();

	constructor(options: ColdTierOptions) {
		this.name = options.name;
		this.store = options.store;
		this.index = options.index;
		this.codecs = options.codecs;
		this.prefix = options.prefix;
		this.clock = options.clock;
		this.header = options.header ?? {};
		this.appendBatch = options.chunkLogIds ?? CHUNK_LOG_IDS;
		this.cacheSize = options.cachedChunks ?? CACHED_CHUNKS;
	}

	/** Every chunk, by first log ID. */
	private async chunks(): Promise<ChunkRef[]> {
		return (await this.index.list()).sort((a, b) => a.first - b.first);
	}

	private async load(ref: ChunkRef): Promise<ChatRecord[]> {
		const cached = this.cache.get(ref.key);
		if (cached) {
			this.cache.delete(ref.key);
			this.cache.set(ref.key, cached);
			return cached;
		}
		const records = await readChunk(this.store, ref.key);
		if (this.cacheSize > 0) {
			this.cache.set(ref.key, records);
			for (const key of this.cache.keys()) {
				if (this.cache.size <= this.cacheSize) break;
				this.cache.delete(key);
			}
		}
		return records;
	}

	/** Writes `records` as the chunk `[first, last]` under `key` (replacing what is there); returns its ref. */
	private async write(key: string, records: readonly ChatRecord[], bounds: { first: number; last: number }): Promise<ChunkRef> {
		this.cache.delete(key);
		const bytes = await writeChunk(this.store, key, records, this.codecs, { ...this.header, apron_archive: 1, exported_at: new Date(this.clock.now()).toISOString() });
		return chunkRef(key, records, bounds, bytes);
	}

	/** Drops chunks from the store, then from the index (a crash between leaves entries only a retried trim visits again). */
	private async discard(refs: readonly ChunkRef[]): Promise<void> {
		if (!refs.length) return;
		for (const ref of refs) this.cache.delete(ref.key);
		await this.store.delete(refs.map((ref) => ref.key));
		await this.index.update({ remove: refs.map((ref) => ref.first) });
	}

	/**
	 * Appends a range, split at the chunks already listed so no two chunks
	 * ever overlap and none is merged with another: records inside a listed
	 * chunk's stretch are merged into that chunk, the new records winning
	 * (INSERT OR REPLACE), and those between chunks become new ones, each at
	 * most a chunk's worth of log IDs. A copy brings a chunk's worth past
	 * every listed chunk, so it makes one chunk; a retry over the same
	 * stretch rewrites the same keys; an import landing among listed chunks
	 * touches each one apart. Chunks are written one at a time, so memory
	 * holds at most one listed chunk and the range itself.
	 */
	async append(range: RecordRange): Promise<void> {
		const fresh = uniqueRecords(range.records);
		if (!fresh.length) return;
		const first = fresh[0].log_id;
		const last = fresh[fresh.length - 1].log_id;
		const listed = await this.chunks();
		let rest = fresh;
		for (const ref of listed.filter((each) => each.first <= last && each.last >= first)) {
			const inside = rest.filter((record) => record.log_id >= ref.first && record.log_id <= ref.last);
			if (!inside.length) continue;
			rest = rest.filter((record) => record.log_id < ref.first || record.log_id > ref.last);
			await this.mergeInto(ref, inside);
		}
		// What lies between listed chunks: new chunks, each inside one gap and at most a chunk's worth.
		const bounds = listed.map((ref) => ref.first);
		let piece: ChatRecord[] = [];
		const flush = async () => {
			if (!piece.length) return;
			const records = piece;
			piece = [];
			const span = { first: records[0].log_id, last: records[records.length - 1].log_id };
			await this.index.update({ put: [await this.write(chunkKey(this.prefix, span.first, this.codecs), records, span)] });
		};
		let ids = 0;
		let gap = -1;
		for (const record of rest) {
			const at = bounds.filter((bound) => bound <= record.log_id).length;
			const startsLogId = !piece.length || piece[piece.length - 1].log_id !== record.log_id;
			if (piece.length && (at !== gap || (startsLogId && ids >= this.appendBatch))) {
				await flush();
				ids = 0;
			}
			gap = at;
			if (startsLogId) ids += 1;
			piece.push(record);
		}
		await flush();
	}

	/**
	 * Merges `records` (all inside `ref`'s stretch) into that chunk. Past a
	 * chunk's worth of log IDs it is split, inside its own stretch: the new
	 * pieces are written and listed first (with the chunk itself, cut), and
	 * the chunk's own object is rewritten last, so a crash between leaves
	 * records twice (reads drop duplicates), never missing.
	 */
	private async mergeInto(ref: ChunkRef, records: readonly ChatRecord[]): Promise<void> {
		const merged = uniqueRecords([...await this.load(ref), ...records]);
		const pieces: ChatRecord[][] = [];
		let ids = 0;
		for (const record of merged) {
			const piece = pieces[pieces.length - 1];
			const startsLogId = !piece || piece[piece.length - 1].log_id !== record.log_id;
			if (!piece || (startsLogId && ids >= this.appendBatch)) {
				pieces.push([record]);
				ids = 1;
				continue;
			}
			if (startsLogId) ids += 1;
			piece.push(record);
		}
		const spans = pieces.map((piece, index) => ({
			first: index === 0 ? ref.first : piece[0].log_id,
			last: index === pieces.length - 1 ? ref.last : pieces[index + 1][0].log_id - 1,
		}));
		const later: ChunkRef[] = [];
		for (const [index, piece] of pieces.entries()) {
			if (index === 0) continue;
			later.push(await this.write(chunkKey(this.prefix, spans[index].first, this.codecs), piece, spans[index]));
		}
		if (later.length) await this.index.update({ put: [chunkRef(ref.key, pieces[0], spans[0], ref.bytes), ...later] });
		await this.index.update({ put: [await this.write(ref.key, pieces[0], spans[0])] });
	}

	/** Records of the chunks `refs` hands out in page order, kept by `keep`, until `limit` distinct log IDs are in. */
	private async gather(refs: readonly ChunkRef[], keep: (record: ChatRecord) => boolean, limit: number, forward: boolean): Promise<ChatRecord[]> {
		const found: ChatRecord[] = [];
		const ids = new Set<number>();
		for (const ref of refs) {
			if (ids.size >= limit) break;
			for (const record of await this.load(ref)) {
				if (!keep(record)) continue;
				found.push(record);
				ids.add(record.log_id);
			}
		}
		return limitByLogId(uniqueRecords(found), limit, forward);
	}

	async scan(from: number, limit: number): Promise<RecordRange> {
		const refs = (await this.chunks()).filter((ref) => ref.last >= from);
		return toRange(await this.gather(refs, (record) => record.log_id >= from, limit, true));
	}

	async read(query: HistoryQuery): Promise<ChatRecord[]> {
		const rooms = new Set(query.roomIds);
		const refs = (await this.chunks()).filter((ref) => ref.first <= query.upper && ref.last >= query.lower && ref.rooms.some((room) => rooms.has(room)));
		if (!query.forward) refs.reverse();
		return this.gather(refs, (record) => rooms.has(record.room_id) && record.log_id >= query.lower && record.log_id <= query.upper, query.limit, query.forward);
	}

	async lookup(logIds: readonly number[]): Promise<ChatRecord[]> {
		const wanted = new Set(logIds);
		const found: ChatRecord[] = [];
		for (const ref of await this.chunks()) {
			if (!logIds.some((id) => id >= ref.first && id <= ref.last)) continue;
			found.push(...(await this.load(ref)).filter((record) => wanted.has(record.log_id)));
		}
		return uniqueRecords(found);
	}

	/** From the index alone: a chunk the bounds cut counts in proportion to the part of its stretch inside them. */
	async stats(context: { lower?: number; upper?: number } = {}): Promise<TierStats> {
		const lower = context.lower ?? 1;
		const upper = context.upper ?? Number.MAX_SAFE_INTEGER;
		let records = 0;
		let bytes = 0;
		let oldest: number | undefined;
		let newest: number | undefined;
		for (const ref of await this.chunks()) {
			const from = Math.max(ref.first, lower);
			const to = Math.min(ref.last, upper);
			if (from > to || !ref.records) continue;
			const share = (to - from + 1) / (ref.last - ref.first + 1);
			records += share >= 1 ? ref.records : Math.round(ref.records * share);
			bytes += share >= 1 ? ref.bytes : Math.round(ref.bytes * share);
			oldest ??= from;
			newest = to;
		}
		return { records, bytes, ...(oldest !== undefined ? { oldest } : {}), ...(newest !== undefined ? { newest } : {}) };
	}

	/**
	 * The floor a retention allows over whole chunks wholly below `below`
	 * (records at or past it are copies held above): the newest chunks that
	 * hold the count's and bytes' threshold share stay, chunks older than
	 * `ageMs` go. The floor is a
	 * chunk's first; undefined while nothing need leave.
	 */
	async floorFor(retention: Retention, context: FloorContext): Promise<number | undefined> {
		const own = (await this.chunks()).filter((ref) => ref.last < context.below);
		if (!own.length) return undefined;
		let floor: number | undefined;
		for (const [limit, size] of [[thresholdCount(retention.records, retention.thresholdPercent), (ref: ChunkRef) => ref.records], [thresholdCount(retention.bytes, retention.thresholdPercent), (ref: ChunkRef) => ref.bytes]] as const) {
			if (limit <= 0) continue;
			let kept = 0;
			for (let index = own.length - 1; index > 0; index -= 1) {
				kept += size(own[index]);
				if (kept >= limit) {
					floor = Math.max(floor ?? 0, own[index].first);
					break;
				}
			}
		}
		if (retention.ageMs && retention.ageMs > 0) {
			const cutoff = context.now - retention.ageMs;
			const fresh = own.find((ref) => ref.last >= cutoff);
			const ageFloor = fresh ? fresh.first : own[own.length - 1].last + 1;
			floor = Math.max(floor ?? 0, ageFloor);
		}
		return floor === undefined || floor <= own[0].first ? undefined : floor;
	}

	/**
	 * `/room clear`: rewrites the chunks below `below` that hold one of
	 * `roomIds` without their records (the index says which do), a chunk
	 * left empty going, oldest first, until at least `max` records went.
	 * Each chunk keeps its stretch and key; a rewritten one is written whole
	 * before the index lists it anew. Returns how many records went.
	 */
	async dropRooms(roomIds: readonly string[], below: number, max: number): Promise<number> {
		const rooms = new Set(roomIds);
		let removed = 0;
		for (const ref of await this.chunks()) {
			if (ref.first >= below || removed >= max) break;
			if (!ref.rooms.some((room) => rooms.has(room))) continue;
			const records = await this.load(ref);
			const kept = records.filter((record) => !rooms.has(record.room_id) || record.log_id >= below);
			removed += records.length - kept.length;
			if (!kept.length) {
				await this.discard([ref]);
				continue;
			}
			if (kept.length === records.length) {
				// Listed with a room it no longer holds: the index alone is put right.
				await this.index.update({ put: [chunkRef(ref.key, kept, ref, ref.bytes)] });
				continue;
			}
			await this.index.update({ put: [await this.write(ref.key, kept, { first: ref.first, last: ref.last })] });
		}
		return removed;
	}

	/**
	 * Deletes chunks wholly below `floor`, oldest first, until at least `max`
	 * records went; a chunk the floor cuts is rewritten without its records
	 * below it. Returns how many records went.
	 */
	async trimBelow(floor: number, max: number): Promise<number> {
		let removed = 0;
		for (const ref of await this.chunks()) {
			if (ref.first >= floor || removed >= max) break;
			if (ref.last < floor) {
				await this.discard([ref]);
				removed += ref.records;
				continue;
			}
			const records = await this.load(ref);
			const kept = records.filter((record) => record.log_id >= floor);
			removed += records.length - kept.length;
			if (!kept.length) {
				await this.discard([ref]);
				continue;
			}
			const cut = await this.write(ref.key, kept, { first: floor, last: ref.last });
			await this.index.update({ put: [cut], remove: [ref.first] });
		}
		return removed;
	}
}
