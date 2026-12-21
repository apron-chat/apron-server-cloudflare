/*
 * Users as records carry them (protocol §3.3: a message's `from`, a
 * reaction set's `from`, a member's `user`), and a user's `ext` (§4.13).
 * Which recorded users a client could have sent, and within which name
 * limits, is @apron/archive's (clientUser, withClientUsers): one rule for a
 * post and an import. The server's own `ext` keys and its `ext` size cap
 * are this server's policy.
 */

import { cloneJson, isPlainObject, utf8Bytes } from "./verdict.ts";

/**
 * Largest serialized `ext` a user keeps (protocol §4.13), after a write's
 * merge: room for an extension's few fields, such as a bridge's nick or a
 * time zone. Every connection of the user carries it in its attachment, and
 * every listing that shows the user carries it in `users`.
 */
export const MAX_USER_EXT_BYTES = 512;

/**
 * Keys of a user's `ext` that the server owns: `permissions` (extension
 * `ext:permissions`), which only the user's own `you` carries. A `me` write
 * of one is ignored, like `roles`, and one stored before is never read.
 */
export const SERVER_USER_EXT_KEYS: readonly string[] = ["permissions"];

/** A user's `ext` without the keys the server owns (SERVER_USER_EXT_KEYS), or undefined when nothing is left. */
export function clientUserExt(ext: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	if (!ext || !SERVER_USER_EXT_KEYS.some((key) => Object.hasOwn(ext, key))) return ext;
	const kept = Object.fromEntries(Object.entries(ext).filter(([key]) => !SERVER_USER_EXT_KEYS.includes(key)));
	return Object.keys(kept).length ? kept : undefined;
}

/** Whether a user's merged `ext` fits MAX_USER_EXT_BYTES. */
export function userExtFits(ext: Record<string, unknown> | undefined): boolean {
	return ext === undefined || utf8Bytes(JSON.stringify(ext)) <= MAX_USER_EXT_BYTES;
}

/** Arabic-script letters that never join the letter after them, so that a zero-width non-joiner after one shows nothing. */
const UNJOINED = "\\u0621-\\u0625\\u0627\\u0629\\u062F-\\u0632\\u0648\\u0671-\\u0673\\u0675-\\u0677\\u0688-\\u0699\\u06C0\\u06C3-\\u06CB\\u06CD\\u06CF\\u06D2\\u06D3\\u06D5\\u06EE\\u06EF";
/** The viramas of the Indic scripts, after which a joiner or non-joiner picks how the letters are drawn. */
const VIRAMAS = "\\u094D\\u09CD\\u0A4D\\u0ACD\\u0B4D\\u0BCD\\u0C4D\\u0CCD\\u0D4D\\u0DCA";
/** The tags after a black flag that make England's, Scotland's and Wales's. */
const FLAG_TAGS = ["gbeng", "gbsct", "gbwls"].map((region) => [...region].map((letter) => String.fromCodePoint(0xE0000 + letter.charCodeAt(0))).join("") + "\u{E007F}");

/**
 * Format characters a display name keeps, since they change how it reads,
 * each only where it may (close to RFC 5892's CONTEXTJ rules): the joiner
 * between emoji, a flag's tags, the joiner and non-joiner between a virama
 * and a letter (and Malayalam's older chillu letters, a virama and a joiner
 * at the end of a word), and the non-joiner between Arabic-script letters
 * that would join (Persian's). Anywhere else they are invisible, and could
 * make two names that look the same differ.
 */
const SHAPING_IN_NAMES = [
	"(?<=\\p{Extended_Pictographic}[\\u{1F3FB}-\\u{1F3FF}\\uFE0F]?)\\u200D(?=\\p{Extended_Pictographic})",
	`(?<=\\u{1F3F4})(?:${FLAG_TAGS.join("|")})`,
	`(?<=[${VIRAMAS}])[\\u200C\\u200D](?=\\p{L})`,
	"(?<=\\u0D4D)\\u200D",
	`(?<=(?![${UNJOINED}])(?=\\p{L})\\p{Script=Arabic}\\p{Mn}*)\\u200C(?=[^\\P{L}\\u0621])(?=\\p{Script=Arabic})`,
].join("|");

/**
 * The UTF-16 units of a name that are read, the rest cut: well past any
 * name limit (MAX_NAME_BYTES), so that a name that long is still refused,
 * while normalizing a frame full of combining marks, whose reordering
 * takes time quadratic in their run, costs nothing to speak of.
 */
const MAX_RAW_NAME = 2_048;

/**
 * Characters a display name drops rather than refuses (Unicode general
 * categories Cc, Cf, Co, Cs, Cn): controls, format characters such as
 * bidirectional overrides and stray zero-width joiners, private use, lone
 * surrogates, and unassigned code points, which the PRECIS Nickname profile
 * disallows. Those SHAPING_IN_NAMES keeps are captured, to be put back.
 */
const INVISIBLE_IN_NAMES = new RegExp(`(${SHAPING_IN_NAMES})|[\\p{Cc}\\p{Cf}\\p{Co}\\p{Cs}\\p{Cn}]`, "gu");

/**
 * A display name as this server keeps it (protocol §3.3: the server may
 * alter names, and `you.name` is the answer), close to the Go server's
 * prepareName: the characters INVISIBLE_IN_NAMES lists dropped, and the
 * PRECIS Nickname profile (RFC 8266): every space separator mapped to
 * U+0020, NFKC compatibility normalization, runs of spaces folded to one,
 * and leading and trailing spaces trimmed. Normalized before the drop too,
 * so that what is kept is judged beside the characters that stay, and
 * cleaning a cleaned name changes nothing. Go's drops every joiner, those
 * SHAPING_IN_NAMES keeps here too. An unassigned code point is dropped
 * with the rest, where Go's PRECIS refuses the whole name, so a name never empties for one character this runtime's Unicode does not
 * know. `""` means no name: each path treats it as it treats a name left
 * out or removed. The length limits apply to the result. Names stored
 * before are kept as they are.
 */
export function cleanName(name: string): string {
	return name.slice(0, MAX_RAW_NAME).normalize("NFKC").replace(INVISIBLE_IN_NAMES, "$1").normalize("NFKC").replace(/\p{Zs}+/gu, " ").trim();
}

/**
 * A recorded user (§3.3): `user_id`, and `name` when it has a non-empty
 * one; with `remote`, a remote user's or a link's `ext.remote`
 * (extension `ext:remote`: the server sets it on every user object of
 * theirs, recorded ones included).
 */
export function recordedUser(userId: string, name: string | null | undefined, remote?: Record<string, unknown>): { user_id: string; name?: string; ext?: { remote: Record<string, unknown> } } {
	return { user_id: userId, ...(name ? { name } : {}), ...(remote ? { ext: { remote: cloneJson(remote) } } : {}) };
}

/** `ext` without `remote` (extension `ext:remote`), which only the server writes: a request's is ignored. */
export function withoutRemoteExt(ext: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	if (!ext || !Object.hasOwn(ext, "remote")) return ext;
	const kept = Object.fromEntries(Object.entries(ext).filter(([key]) => key !== "remote"));
	return Object.keys(kept).length ? kept : undefined;
}

/** An empty value (`""`, `[]`, `{}`), which clears a key in a merge (protocol §3.3, §4.13). */
function emptyValue(value: unknown): boolean {
	return value === "" || (Array.isArray(value) && value.length === 0) || (isPlainObject(value) && Object.keys(value).length === 0);
}

/**
 * Merges a write's `ext` into the stored one, one level deep (protocol §4.13):
 * each key the write carries replaces the stored value whole, a key whose
 * value is empty (`""`, `[]`, `{}`) is removed, and keys it leaves out stay.
 * `null` is an ordinary value. Without a write, or with `{}`, the stored
 * `ext` is unchanged. Undefined when nothing is left. Built from entries, so
 * a `"__proto__"` key is an ordinary own key, never a prototype.
 */
export function mergeExt(stored: unknown, write: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	const merged = new Map<string, unknown>(isPlainObject(stored) ? Object.entries(stored) : []);
	for (const [key, value] of Object.entries(write ?? {})) {
		if (emptyValue(value)) merged.delete(key);
		else merged.set(key, value);
	}
	return merged.size ? cloneJson(Object.fromEntries(merged)) : undefined;
}
