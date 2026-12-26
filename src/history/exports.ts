/*
 * Backups: full ARCHIVE.md exports written to the history blob
 * store (HISTORY_BLOB) under `backups/`, keeping the newest BACKUP_KEEP of
 * each kind: `scheduled` (every BACKUP_EVERY) and `manual` (an admin's
 * `/backup export`), on the same settings (src/config.ts).
 *
 * A backup goes through the codec chain it is given (history/config.ts,
 * HISTORY_CODECS) on its way to the store, and is named for it (`.jsonl`
 * and each codec's extension) and records it in its metadata
 * (storage/encoding.ts), so an import knows how to read it back. What the
 * chain does to the bytes is its own; an authenticating codec in it would
 * also make imports of this server's own backups verified (`users match`).
 *
 * The export streams into the store's writer (R2: a multipart upload), so
 * it is never held whole in memory; a failure aborts the upload, leaving
 * nothing behind.
 */

import { ARCHIVE_CODECS, type ArchiveCodec, type ArchiveHeader, type ArchiveLines, type ArchiveWriter, archiveName, archiveSink, encodedSource, jsonlWriter, type OpenedArchive, type Provenance, readEncodedArchive, utf8Length } from "@apron/archive";
import { MAX_IMPORT_RECORDS } from "./archive/import";
import { type ExportOptions, type ExportReport, exportArchive } from "./archive/export";
import type { HistoryChain } from "./chain";
import type { Clock } from "./records";
import type { ExportPort } from "./tier";
import { storedChain, storedOptions } from "./storage/encoding";
import type { BlobStore } from "./storage/store";

/** The backup settings (the BACKUP_* vars, parsed by src/config.ts). */
export interface BackupSettings {
	/** How often the scheduled backup runs, in seconds; undefined: on demand only (`/backup export`). */
	everySeconds?: number;
	/** How many backup files of each kind are kept, newest first. */
	keep: number;
	/** Whether private rooms are backed up. */
	privateRooms: boolean;
}

/** A scheduled backup, or one an admin asked for. */
export type BackupKind = "scheduled" | "manual";

/** Where backups live in the history blob store. */
export const BACKUP_PREFIX = "backups/";

/** `2026-11-19T17:30:05.123Z` → `20261119-173005`: sorts in time order. */
export function exportStamp(now: number): string {
	return new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
}

/** A backup's object key: `backups/<server>-<kind>-<date>.jsonl`, with the codecs' extensions. */
export function backupKey(kind: BackupKind, server: string, now: number, codecs: readonly ArchiveCodec[]): string {
	return archiveName(`${BACKUP_PREFIX}${server}-${kind}-${exportStamp(now)}`, codecs);
}

/**
 * One kind's backups: the prefix to list, and the pattern their keys match
 * whole (`.jsonl`, with known codecs' extensions), so the other kind,
 * another server's, or anything else under `backups/` is never taken for one.
 */
export function backupFamily(kind: BackupKind, server: string, registry: Readonly<Record<string, ArchiveCodec>> = ARCHIVE_CODECS): { prefix: string; pattern: RegExp } {
	const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const prefix = `${BACKUP_PREFIX}${server}-${kind}-`;
	const extensions = Object.values(registry).map((codec) => escape(codec.extension)).join("|");
	return { prefix, pattern: new RegExp(`^${escape(prefix)}\\d{8}-\\d{6}\\.jsonl${extensions ? `(?:${extensions})*` : ""}$`) };
}

export { MAX_IMPORT_RECORDS };

/**
 * The largest archive `/backup import` reads, decoded (and stored). The
 * import streams it, twice, holding neither file nor records
 * (MAX_IMPORT_RECORDS bounds what it holds); this bounds the time it takes:
 * its first pass parses and checks every record, about 17 MiB a second
 * measured in workerd, so this much takes some 15 seconds of one
 * invocation's 30, and a run after a failure takes it again.
 */
export const MAX_IMPORT_BYTES = 256 * 1024 * 1024;

/** A backup past what an import takes, by records or decoded bytes: said with its size, so an operator knows before needing it. */
export function importableWarning(records: number, decodedBytes: number): string {
	const mib = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MiB`;
	const over = records > MAX_IMPORT_RECORDS ? `${records} records, more than the ${MAX_IMPORT_RECORDS}`
		: decodedBytes > MAX_IMPORT_BYTES ? `${mib(decodedBytes)} decoded, more than the ${mib(MAX_IMPORT_BYTES)}` : undefined;
	if (!over) return "";
	return `\nThis backup holds ${over} \`/backup import\` takes: it cannot be imported here whole. Export rooms in parts (\`/backup export <room_id>...\`) to have importable backups.`;
}

export interface BackupResult extends ExportReport {
	key: string;
	deleted: string[];
	/** The archive's size before the codec chain (what an import decodes and holds). */
	decodedBytes: number;
}

/**
 * Backups in a blob store: written through the codec chain this store is
 * made with (history/config.ts HISTORY_CODECS), named and recorded for it,
 * and read back through what each records. Callers name kinds and keys,
 * never codecs or content types.
 */
export class BackupStore {
	constructor(private readonly blobs: BlobStore, private readonly codecs: readonly ArchiveCodec[]) {}

	/** A backup's key: `backups/<server>-<kind>-<date>.jsonl`, with the chain's extensions. */
	key(kind: BackupKind, server: string, now: number): string {
		return backupKey(kind, server, now, this.codecs);
	}

	/**
	 * Writes one archive under `key` with `fill`, through the chain, streamed
	 * into the store (R2: a multipart upload); a failure aborts it, leaving
	 * nothing. A key taken already (a backup this second) fails it.
	 */
	async write<T>(key: string, fill: (archive: ArchiveWriter) => Promise<T>): Promise<{ value: T; decodedBytes: number }> {
		// Keys are to the second: a second backup within it would replace the first.
		if ((await this.blobs.list(key, { limit: 1 })).keys.some((entry) => entry.key === key)) {
			throw new Error(`the backup ${key} exists already (another backup this second): try again in a moment`);
		}
		const writer = await this.blobs.writer(key, storedOptions(this.codecs));
		// The archive's lines as written, counted before the chain: what an import decodes.
		let decodedBytes = 0;
		const sink = archiveSink((bytes) => writer.write(bytes), this.codecs);
		const lines = jsonlWriter((line) => {
			decodedBytes += utf8Length(line) + (line.endsWith("\n") ? 0 : 1);
			return sink.write(line);
		});
		const archive: ArchiveWriter = { ...lines, close: async () => { await lines.close(); await sink.close(); } };
		try {
			const value = await fill(archive);
			await writer.close();
			return { value, decodedBytes };
		} catch (error) {
			await sink.abort(error);
			await writer.abort().catch(() => undefined);
			throw error;
		}
	}

	/** Deletes `kind`'s backups of `server` past the newest `keep` (keys sort by date); returns the keys deleted. */
	async prune(kind: BackupKind, server: string, keep: number): Promise<string[]> {
		const family = backupFamily(kind, server);
		const keys: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await this.blobs.list(family.prefix, { limit: 1_000, ...(cursor ? { cursor } : {}) });
			keys.push(...page.keys.map((entry) => entry.key).filter((entry) => family.pattern.test(entry)));
			cursor = page.cursor;
		} while (cursor);
		keys.sort();
		const deleted = keys.length > keep ? keys.slice(0, keys.length - keep) : [];
		if (deleted.length) await this.blobs.delete(deleted);
		return deleted;
	}

	/**
	 * Reads the archive under `key` whole, through the codecs it records (or
	 * its name says), bounded to `maxBytes` stored and decoded, and says what
	 * it is (`provenance`); undefined if there is none. A codec it names that
	 * this server lacks fails it.
	 */
	async open(key: string, maxBytes: number): Promise<OpenedArchive | undefined> {
		const object = await this.blobs.get(key);
		if (!object) return undefined;
		// Read whole before anything is written (an import plans first): bounded, so a file cannot exhaust the object's memory.
		if (object.size > maxBytes) throw new Error(`${key} is ${object.size} bytes; an import reads at most ${maxBytes}`);
		return readEncodedArchive(await object.stream(), { codecs: storedChain(key, object), maxBytes });
	}

	/**
	 * The archive under `key` as lines an import reads twice (ArchiveLines),
	 * each read fetching it again and decoding it through the codecs it
	 * records (or its name says), bounded to `maxBytes` stored and decoded,
	 * and what it is (`provenance`); undefined if there is none. A codec it
	 * names that this server lacks, or an object that changes between reads,
	 * fails it.
	 */
	async source(key: string, maxBytes: number): Promise<{ source: ArchiveLines; provenance: Provenance } | undefined> {
		const object = await this.blobs.get(key);
		if (!object) return undefined;
		if (object.size > maxBytes) throw new Error(`${key} is ${object.size} bytes; an import reads at most ${maxBytes}`);
		const codecs = storedChain(key, object);
		const size = object.size;
		const source = encodedSource(async () => {
			const again = await this.blobs.get(key);
			if (!again || again.size !== size) throw new Error(`${key} changed while it was being imported`);
			return again.stream();
		}, { codecs, maxBytes });
		return { source, provenance: codecs.some((codec) => codec.authenticates) ? "verified" : "unverified" };
	}
}

/**
 * Writes one backup of the whole chain (its records, `server`'s rooms
 * and users) to `backups`, then deletes this kind's backups past the
 * newest `keep`.
 */
export async function writeBackup(chain: HistoryChain, server: ExportPort, backups: BackupStore, settings: BackupSettings, kind: BackupKind, options: { server: string; clock: Clock; roomIds?: string[]; excludeRoomIds?: readonly string[]; header?: Partial<ArchiveHeader>; prepare: ExportOptions["prepare"]; maxMembers?: number }): Promise<BackupResult> {
	const key = backups.key(kind, options.server, options.clock.now());
	// Rooms left out (limited rooms, `/room limit`) are not listed either: the backup holds nothing of them.
	const excluded = new Set(options.excludeRoomIds ?? []);
	const source: ExportPort = excluded.size ? { ...server, rooms: async () => (await server.rooms()).filter((room) => !excluded.has(room.listing.room_id)) } : server;
	const { value: report, decodedBytes } = await backups.write(key, (archive) => exportArchive(chain, source, archive, {
		clock: options.clock, header: { server: options.server, ...options.header }, ...(options.roomIds ? { roomIds: options.roomIds } : {}),
		privateRooms: settings.privateRooms,
		prepare: options.prepare,
		...(options.maxMembers !== undefined ? { maxMembers: options.maxMembers } : {}),
	}));
	return { ...report, key, decodedBytes, deleted: await backups.prune(kind, options.server, settings.keep) };
}
