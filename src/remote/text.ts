/**
 * Text of copies and forwarded writes (extension `ext:remote`): each `@id`
 * mapped between servers, and the links of Appendix A.4 given the server
 * they refer to, outside the code of Markdown text.
 */

/**
 * Rewrites each `@id` of `body.text` whose id `ids` maps (Appendix A.3:
 * the longest run of `[A-Za-z0-9_.+@:-]` ending in a letter, digit or `_`,
 * after an `@` that no letter or digit precedes); in Markdown text
 * (`markdown`), outside code spans and fenced code, which plain text has none of.
 */
export function rewriteMentions(text: string, ids: ReadonlyMap<string, string>, markdown = true): string {
	if (!ids.size || !text.includes("@")) return text;
	let out = "";
	let index = 0;
	while (index < text.length) {
		if (markdown && text[index] === "`") {
			// A run of backticks opens code that the same run closes; unclosed, it is text.
			let run = 1;
			while (text[index + run] === "`") run += 1;
			const close = closingTicks(text, index + run, run);
			const end = close < 0 ? index + run : close;
			out += text.slice(index, end);
			index = end;
			continue;
		}
		if (text[index] === "@" && !/[A-Za-z0-9]/.test(text[index - 1] ?? "")) {
			const match = /^[A-Za-z0-9_.+@:-]+/.exec(text.slice(index + 1));
			let id = match?.[0] ?? "";
			while (id && !/[A-Za-z0-9_]$/.test(id)) id = id.slice(0, -1);
			if (id && /^[A-Za-z0-9_]/.test(id) && ids.has(id)) {
				out += "@" + ids.get(id);
				index += 1 + id.length;
				continue;
			}
		}
		out += text[index];
		index += 1;
	}
	return out;
}

/** The prefixes of the links of Appendix A.4. */
const LINK_PREFIXES = ["https://link.apron.chat/#", "apron:?"];

/**
 * A value of a link's keys (Appendix A.4): `application/x-www-form-urlencoded`
 * (a space is `+`; only letters, digits and `-._~` stay as they are), with
 * `:` and `/` left as they are.
 */
export function linkValue(value: string): string {
	return encodeURIComponent(value)
		.replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
		.replace(/%20/g, "+").replace(/%3A/g, ":").replace(/%2F/g, "/");
}

/**
 * Links in text without `server` refer to their server (Appendix A.4):
 * gives each the `server` key with `self`, form-encoded, first. In
 * Markdown text (`markdown`), code spans and fenced code stay as they are,
 * as for mentions (rewriteMentions).
 */
export function addServerToLinks(text: string, self: string, markdown = true): string {
	if (!text.includes("apron")) return text;
	let out = "";
	let index = 0;
	while (index < text.length) {
		if (markdown && text[index] === "`") {
			let run = 1;
			while (text[index + run] === "`") run += 1;
			const close = closingTicks(text, index + run, run);
			const end = close < 0 ? index + run : close;
			out += text.slice(index, end);
			index = end;
			continue;
		}
		const prefix = LINK_PREFIXES.find((candidate) => text.startsWith(candidate, index));
		if (!prefix) {
			out += text[index];
			index += 1;
			continue;
		}
		const start = index + prefix.length;
		let end = start;
		while (end < text.length && !" \t\r\n<>\"'`)]".includes(text[end]!)) end += 1;
		const keys = text.slice(start, end);
		const hasServer = keys.split("&").some((pair) => pair.split("=", 1)[0] === "server");
		out += prefix + (hasServer ? "" : `server=${linkValue(self)}${keys ? "&" : ""}`) + keys;
		index = end;
	}
	return out;
}

/**
 * Where code opened by a run of `run` backticks before `from` ends: just
 * after the next run of exactly as many (CommonMark), or -1 when none does.
 */
function closingTicks(text: string, from: number, run: number): number {
	for (let index = from; index < text.length;) {
		if (text[index] !== "`") {
			index += 1;
			continue;
		}
		let length = 1;
		while (text[index + length] === "`") length += 1;
		if (length === run) return index + length;
		index += length;
	}
	return -1;
}
