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
/** Joiners, variation selectors and tags: invisible by themselves, and kept by SHAPING_IN_NAMES alone. */
const SHAPERS = "\\u200C\\u200D\\u180B-\\u180F\\uFE0E\\uFE0F\\u{E0020}-\\u{E007F}\\u{E0100}-\\u{E01EF}";

/**
 * Invisible characters a display name keeps, since they change how it
 * reads, each only where it may (for joiners, close to RFC 5892's CONTEXTJ
 * rules, which PRECIS follows): the joiner between emoji, the selector of an
 * emoji's or a keycap's presentation, a flag's tags, the joiner and
 * non-joiner between a virama and a letter (and Malayalam's older chillu
 * letters, a virama and a joiner at the end of a word), the non-joiner
 * between Arabic-script letters that would join (Persian's), and the
 * selectors of a Han character's variant (Japanese names') and a Mongolian
 * letter's form. Anywhere else they show nothing, and could make two names
 * that look the same differ.
 */
const SHAPING_IN_NAMES = [
	"(?<=\\p{Extended_Pictographic}[\\u{1F3FB}-\\u{1F3FF}\\uFE0F]?)\\u200D(?=\\p{Extended_Pictographic})",
	"(?<=\\p{Extended_Pictographic})[\\uFE0E\\uFE0F]",
	"(?<=[0-9#*])\\uFE0F(?=\\u20E3)",
	`(?<=\\u{1F3F4})(?:${FLAG_TAGS.join("|")})`,
	`(?<=[${VIRAMAS}])[\\u200C\\u200D](?=\\p{L})`,
	"(?<=\\u0D4D)\\u200D",
	`(?<=(?![${UNJOINED}])(?=\\p{L})\\p{Script=Arabic}\\p{Mn}*)\\u200C(?=[^\\P{L}\\u0621])(?=\\p{Script=Arabic})`,
	"(?<=\\p{Script=Han})[\\u{E0100}-\\u{E01EF}]",
	"(?<=(?=\\p{L})\\p{Script=Mongolian})[\\u180B-\\u180F]",
].join("|");
const SHAPERS_IN_NAMES = new RegExp(`(${SHAPING_IN_NAMES})|[${SHAPERS}]`, "gu");

/**
 * The UTF-16 units of a name that are read, the rest cut: well past any
 * name limit (MAX_NAME_BYTES), so that a name that long is still refused,
 * while normalizing a frame full of combining marks, whose reordering
 * takes time quadratic in their run, costs nothing to speak of.
 */
const MAX_RAW_NAME = 2_048;

/**
 * Characters a display name always drops rather than refuses: those of the
 * Unicode categories Cc, Cf, Co, Cs, Cn, Zl and Zp (controls, format
 * characters such as bidirectional overrides, private use, lone surrogates,
 * unassigned code points, line and paragraph separators), and those that
 * show nothing (Default_Ignorable_Code_Point: Hangul fillers and the like).
 * SHAPERS are judged after, by what stands beside them.
 */
const DROPPED_IN_NAMES = new RegExp(`(?![${SHAPERS}])[\\p{Cc}\\p{Cf}\\p{Co}\\p{Cs}\\p{Cn}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}]`, "gu");

/**
 * A display name as cleanName leaves it: the only kind the store writes,
 * that is compared with a stored one (sameName), or that a user object
 * carries. A raw string is none until cleanName makes it one, so one that
 * skipped it does not compile. A name read back from storage is typed as
 * one (rows.ts), as the store's writes take only these; names stored
 * before cleaning are read as they are.
 */
export type CleanName = string & { readonly __brand: "CleanName" };

/**
 * A display name as this server keeps it (protocol §3.3: the server may
 * alter names, and `you.name` is the answer), by the rules the Go server
 * follows too (its `aprond/internal/names`; both run the cases of
 * `test/content/names.json`): DROPPED_IN_NAMES dropped; NFKC compatibility
 * normalization; SHAPERS kept only where they change how the name reads;
 * every space separator mapped to U+0020, runs of them folded to one, and
 * the ends trimmed. That is the PRECIS Nickname profile (RFC 8266), but
 * dropping what the profile would refuse the whole name for, and keeping
 * emoji whole. Cleaning a cleaned name changes nothing. `""` means no name: each path treats it as it
 * treats a name left out or removed. The length limits apply to the result.
 * Names stored before are kept as they are.
 *
 * The one constructor of CleanName.
 */
export function cleanName(name: string): CleanName {
	let text = name.slice(0, MAX_RAW_NAME).replace(DROPPED_IN_NAMES, "").normalize("NFKC");
	// Again when that changed it: what is dropped may let a mark move between a letter's virama and the joiner kept for it.
	for (let shaped = ""; (shaped = text.replace(SHAPERS_IN_NAMES, "$1").normalize("NFKC")) !== text; ) text = shaped;
	return text.replace(/\p{Zs}+/gu, " ").trim() as CleanName;
}

/**
 * Whether two names are the same, for "did the name change": clean on both
 * sides, so a raw name is never compared with a stored one (it would differ
 * on every request for a name that cleaning changes).
 */
export function sameName(a: CleanName | undefined, b: CleanName | undefined): boolean {
	return a === b;
}

/** No name (`""`), which each path treats as a name left out or removed. */
export const NO_NAME: CleanName = cleanName("");

/**
 * A clean name cut to `limits` by whole code points (and bytes, where
 * given), then cleaned again: the cut may leave half an emoji's joiner at
 * the end.
 */
export function fitName(name: CleanName, limits: { maxNameCodePoints: number; maxNameBytes?: number }): CleanName {
	const points = [...name].slice(0, limits.maxNameCodePoints);
	if (limits.maxNameBytes !== undefined) while (utf8Bytes(points.join("")) > limits.maxNameBytes) points.pop();
	return cleanName(points.join(""));
}

/**
 * A recorded user (§3.3): `user_id`, and `name` when it has a non-empty
 * one; with `remote`, a remote user's or a link's `ext.remote`
 * (extension `ext:remote`: the server sets it on every user object of
 * theirs, recorded ones included).
 */
export function recordedUser(userId: string, name: CleanName | null | undefined, remote?: Record<string, unknown>): { user_id: string; name?: CleanName; ext?: { remote: Record<string, unknown> } } {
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
