// Email sign-in (protocol §4.11, scheme `email`): addresses, codes, link
// tokens, and the message a proposal sends. Proposals and approvals are in
// index.ts, and an account's address is one of its sign-ins, stored as an
// external one is (domain.ts, StoredCredential.external); this module holds
// what needs no storage, so config.ts and the tests can use it too.

import { escapeHtml } from "./html.ts";

/** The longest address taken, in characters (RFC 5321's path limit, less its angle brackets). */
export const MAX_EMAIL_CHARS = 254;
/** The longest `state` a proposal may carry, in UTF-8 bytes (§4.11.1). */
export const MAX_EMAIL_STATE_BYTES = 256;
/**
 * The shortest `state` taken: it must be unguessable (§4.11.1), since a code
 * presented with it works on any connection (§4.11.2). 16 characters of
 * base64url are 96 bits; clients that follow OAuth's practice send 43.
 */
export const MIN_EMAIL_STATE_CHARS = 16;
/** Digits in a code typed on the connection that proposed (§4.11.2). */
export const EMAIL_CODE_DIGITS = 6;
/** Link tokens start with this, so `auth` tells them from other tokens without a storage read. */
const EMAIL_LINK_TOKEN_PREFIX = "apron_email_";
/** Where links open when the deployment names no page (`AUTH_EMAIL_LINK_URL`): the protocol's universal link (Appendix A.4). */
export const DEFAULT_EMAIL_LINK_URL = "https://link.apron.chat/";

/**
 * An address as accounts hold it, or null when it is not one this server
 * mails: trimmed and lowercased (so one inbox has one spelling), at most
 * MAX_EMAIL_CHARS, one `@` between a local part of printable ASCII other
 * than quotes, backticks, brackets, commas, semicolons, colons and
 * backslashes (no
 * quoted local parts, display names, or comments), and a domain of at least
 * two dot-separated labels of letters, digits and hyphens. Strict on
 * purpose: the address goes in a header, and nothing a sender could not
 * type is worth the risk.
 */
export function normalizeEmail(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const address = value.trim().toLowerCase();
	if (!address || address.length > MAX_EMAIL_CHARS) return null;
	const at = address.lastIndexOf("@");
	if (at <= 0 || at !== address.indexOf("@")) return null;
	const local = address.slice(0, at);
	const domain = address.slice(at + 1);
	if (local.length > 64 || !/^[!#$%&'*+\-/=?^_{|}~.a-z0-9]+$/.test(local)) return null;
	if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
	const labels = domain.split(".");
	if (labels.length < 2 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
	if (/^[0-9]+$/.test(labels[labels.length - 1])) return null;
	return address;
}

/**
 * The inbox a normalized address most likely reaches, for the limit on
 * emails to it: without a `+tag`, which would otherwise give one inbox any
 * number of limits. Accounts keep the address as given.
 */
export function emailInbox(address: string): string {
	return address.replace(/^([^+@]+)\+[^@]*/, "$1");
}

/**
 * Whether `state` is one a proposal may carry: MIN_EMAIL_STATE_CHARS to
 * MAX_EMAIL_STATE_BYTES bytes of printable ASCII (§4.11.1). It goes back
 * unchanged in the link's fragment, form-encoded, so nothing else needs
 * escaping rules.
 */
export function validEmailState(state: string): boolean {
	return state.length >= MIN_EMAIL_STATE_CHARS && state.length <= MAX_EMAIL_STATE_BYTES && /^[\x21-\x7e]+$/.test(state);
}

/** A uniformly random code of EMAIL_CODE_DIGITS digits, leading zeros kept. */
export function emailCode(): string {
	const limit = 10 ** EMAIL_CODE_DIGITS;
	// The largest multiple of `limit` below 2^32, so taking the remainder is uniform.
	const bound = Math.floor(0x1_0000_0000 / limit) * limit;
	const word = new Uint32Array(1);
	for (;;) {
		crypto.getRandomValues(word);
		if (word[0] < bound) return String(word[0] % limit).padStart(EMAIL_CODE_DIGITS, "0");
	}
}

/** Whether a presented token is shaped like a code (§4.11.2), which needs the connection that proposed or the proposal's `state`. */
export function isEmailCode(token: string): boolean {
	return token.length === EMAIL_CODE_DIGITS && /^[0-9]+$/.test(token);
}

/**
 * A link's token: the ID of the proposal it approves (64 hex digits), then
 * the `secret` that approves it (128 random bits, in base64url), so it works
 * on any connection (§4.11.2) and finds its proposal with one read.
 */
export function emailLinkToken(proposal: string, secret: string): string {
	return `${EMAIL_LINK_TOKEN_PREFIX}${proposal}${secret}`;
}

/** A link token's parts, or null for any other token. */
export function parseEmailLinkToken(token: string): { proposal: string; secret: string } | null {
	const parts = /^apron_email_([0-9a-f]{64})([A-Za-z0-9_-]{22})$/.exec(token);
	return parts && { proposal: parts[1], secret: parts[2] };
}

/**
 * The sign-in link a proposal sends (§4.11.2, Appendix A.4): `page`, with
 * the server's address, the link token, and the proposal's `state` in its
 * fragment, which replaces any fragment `page` has. Written only for a
 * proposal that carried `state`, so the client that proposed can tell its
 * own link from one someone else sent it. `state` is the client's text, so
 * its `:` and `/` are encoded, and it can't read as another address.
 */
export function emailLink(page: string, keys: { server: string; token: string; state: string }): string {
	const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
	const server = encode(keys.server).replace(/%3A/g, ":").replace(/%2F/g, "/");
	return `${page.split("#")[0]}#server=${server}&token=${encode(keys.token)}&state=${encode(keys.state)}`;
}

/**
 * What a proposal is for, as the email tells its reader: signing in to the
 * account that holds the address, signing up a new one, or adding the
 * address to an account.
 */
export type EmailPurpose =
	| { kind: "sign-in"; userId: string }
	| { kind: "sign-up" }
	| { kind: "add"; userId: string };

/** An email as the `EMAIL` binding sends it, less its addresses. */
export interface EmailMessage { subject: string; text: string; html: string }

/** A server title or address on one line, so it can't add header lines. */
const oneLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();
/** A server's address as people know it: `chat.example`, or `chat.example/ws`; only an insecure one keeps its scheme. */
const shortAddress = (address: string) => oneLine(address).replace(/^wss:\/\//, "").replace(/\/$/, "");
const htmlPage = (paragraphs: string[]) => `<!doctype html>\n<html lang="en"><body style="font-family:sans-serif;font-size:16px;line-height:1.5">\n${paragraphs.join("\n")}\n</body></html>`;

/**
 * The email that tells an address it no longer signs in to `userId`:
 * another replaced it, or it was removed. Its owner may not be the one who
 * did that, so it says what to do then. The new address isn't named, since
 * whoever reads the old one's mail may not be the account's owner any more.
 */
export function emailRemovedNotice(input: { server: string; address: string; userId: string; change: "replaced" | "removed" }): EmailMessage {
	const server = oneLine(input.server) || "Apron";
	const lines = [
		`This email address no longer signs in to ${server} as ${input.userId}. It was ${input.change === "replaced" ? "replaced with another one" : "removed from the account"}.`,
		`Wasn't you? Someone may have access to your account. Ask an admin of ${shortAddress(input.address)} to reset it.`,
	];
	return {
		subject: `Your ${server} sign-in email was ${input.change}`,
		text: lines.join("\n\n"),
		html: htmlPage(lines.map((line) => `<p>${escapeHtml(line)}</p>`)),
	};
}

/**
 * The email a proposal sends: a subject, and a body with the code, what
 * approving it does, the server's `address` (§4.11.2), the link (when the
 * proposal carried `state`), and when it expires. The code comes first, once
 * and unspaced, under the words "verification code", since mail apps that
 * offer to copy a code find it by the text. The body is plain text and HTML,
 * since mail filters distrust a short text with a bare link; everything in
 * the HTML is escaped, so the server title, which an admin sets, cannot add
 * markup, and it sets no colors, so dark modes work.
 */
export function emailMessage(input: { server: string; address: string; code: string; link?: string; purpose: EmailPurpose; minutes: number }): EmailMessage {
	const { code, link, purpose } = input;
	const server = oneLine(input.server) || "Apron";
	const address = shortAddress(input.address);
	const [action, byLink] = purpose.kind === "sign-in"
		? [`sign in to ${server} as ${purpose.userId}`, "sign in with this link"]
		: purpose.kind === "sign-up"
			? [`create an account on ${server}`, "sign up with this link"]
			: [`add this address to ${purpose.userId} on ${server}`, "add it with this link"];
	const lead = `Your verification code to ${action}:`;
	// The server's address, so the code is typed only where it belongs: a
	// server that asked another for this address's code can't get it (§4.11.2).
	const rules = `Expires in ${input.minutes} minutes. Only enter the code in an app connected to ${address}.`;
	const ignore = "Wasn't you? Someone may have mistyped their email. You can ignore this.";
	const text = [`${lead} ${code}`, ...(link ? [`Or ${byLink}:\n${link}`] : []), rules, ignore].join("\n\n");
	const e = escapeHtml;
	const html = [
		`<p>${e(lead)}</p>`,
		`<p style="font-size:32px;font-weight:bold;letter-spacing:4px;margin:16px 0">${e(code)}</p>`,
		...(link ? [`<p>Or <a href="${e(link)}">${byLink}</a>.</p>`] : []),
		`<p>${e(rules)}</p>`,
		`<p>${e(ignore)}</p>`,
	];
	return {
		subject: `${code} is your ${server} verification code`,
		text,
		html: htmlPage(html),
	};
}
