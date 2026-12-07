/*
 * The sign-in pages' HTML: the passkey page (`/passkey`) and, where
 * `external` is offered, `/oauth/authorize`. Both are one server-rendered
 * page with a small inline script that runs `navigator.credentials` on the
 * server's own origin, so the passkey's RP ID always fits. The wording is
 * SPEC.md's (section 5, Passkey page), on one screen: who is asking
 * and what they get, before the passkey. A verified passkey goes straight
 * back to the client with its code; the device's passkey sheet has already
 * shown which account it is.
 */
import type { ExternalKind } from "./domain";
import { legacyPageParts } from "./legacy-passkeys-page";
import {
	CREATE_ACCOUNT_PATH, ETHEREUM_BEGIN_PATH, ETHEREUM_FINISH_PATH, BLUESKY_BEGIN_PATH, PAGE_BEGIN_PATH, PAGE_FINISH_PATH, PAGE_PREPARED_FRESH_MS, type SignInPage,
} from "./oauth";

/** What a sign-in page shows: everything is text, escaped here. */
export interface SignInPageView {
	page: SignInPage;
	/**
	 * The page's first screen: `login`, `register`, or `add`, an addition for
	 * `account`; on `/oauth/authorize`, `create`, a new account's name for an
	 * external sign-in (`create`).
	 */
	start: "login" | "register" | "add" | "create";
	/** The server's title, as in the `server` frame ("Apron Demo"). */
	title: string;
	/** The server's host, such as `server.apron.chat`. */
	host: string;
	/** Who is asking, at the start of a sentence and within one (clientLabel). */
	who: string;
	client: string;
	/** Whether the server recognises the client, which drops "Unverified app." */
	recognised: boolean;
	/** The account an addition adds to. */
	account?: { userId: string; name: string };
	/** On a sign-in screen, a previous RP ID (`AUTH_PASSKEY_LEGACY_RP_ID`) whose passkeys it also finds (src/legacy-passkeys-page.ts), beside `rpId`. */
	legacyRpId?: string;
	rpId?: string;
	/** With `legacyRpId`, which RP ID to ask for first where the server knows (`firstKind`); else the device's choice. */
	first?: "login" | "legacy";
	/** The page's own query, which its script sends back with begin. */
	query: string;
	/** Where Cancel goes: the redirect with `error=access_denied`. */
	deny: string;
	/** On `/oauth/authorize`, the ways it signs in: a passkey (unless `passkey` is false, AUTH_PASSKEY_PAGE off), Ethereum, Bluesky. */
	ways?: { passkey?: boolean; ethereum?: boolean; bluesky?: boolean };
	/**
	 * On `/oauth/authorize` with Ethereum, a WalletConnect project ID
	 * (AUTH_SIWE_WALLETCONNECT_PROJECT_ID): the page also reaches a wallet on
	 * another device, or in an app, through `/oauth/wallet-connect.js`.
	 */
	walletConnect?: { projectId: string };
	/** On `/oauth/authorize`, the way the client's user chose (ext:auth_external `prefer`, the page's `provider`): it leads, the others wait under "Other ways to sign in". */
	provider?: "passkey" | "ethereum" | "bluesky";
	/** On `/oauth/authorize`, a new account for an external sign-in, whose name the page asks for. */
	create?: NewAccountView;
	/** The longest name the page takes, in code points (the server's name limit). */
	maxName?: number;
	/** A problem to show as the page opens, such as a Bluesky sign-in that came back without one. */
	notice?: string;
}

/** A new account for an external sign-in, on the page's `create` screen. */
export interface NewAccountView {
	/** The handle that names it to `POST /oauth/create`. */
	ticket: string;
	kind: ExternalKind;
	/** The name the page suggests: the ENS name or the handle, or empty. */
	name: string;
	/** The account's `user_id`, where the sign-in's own name makes it (`alice.bsky.social`, `vitalik.eth`). */
	userId?: string;
}

/** WalletConnect's relay, which the page's WalletConnect script talks to (browser/wallet-connect.ts). */
export const WALLETCONNECT_RELAY = "wss://relay.walletconnect.org";
/** WalletConnect's Verify: a hidden frame through which the wallet learns this page's origin, to warn of a page that only claims it. */
export const WALLETCONNECT_VERIFY = "https://verify.walletconnect.org";

/**
 * Headers every sign-in page response carries: never framed, never cached,
 * no referrer to the client. On `/oauth/authorize` with Ethereum (`wallets`),
 * `data:` images too, the icons wallets announce themselves with (EIP-6963);
 * with WalletConnect (`walletConnect`), its relay and its Verify frame. The
 * WalletConnect script itself is the page's own, loaded with the nonce.
 */
export function pageHeaders(nonce?: string, options: { wallets?: boolean; walletConnect?: boolean } = {}): Headers {
	const script = nonce ? `'nonce-${nonce}'` : "'none'";
	const images = options.wallets ? "; img-src data:" : "";
	const connect = options.walletConnect ? `'self' ${WALLETCONNECT_RELAY} ${WALLETCONNECT_VERIFY}` : "'self'";
	const frames = options.walletConnect ? `; frame-src ${WALLETCONNECT_VERIFY}` : "";
	return new Headers({
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "no-store",
		"Content-Security-Policy": `default-src 'none'; script-src ${script}; style-src ${script}${images}; connect-src ${connect}${frames}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
		"X-Frame-Options": "DENY",
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
	});
}

export function escapeHtml(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

/** JSON inside a `<script type="application/json">`: no `<` can close the element. */
function scriptJson(value: unknown): string {
	return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

export const STYLE = `
:root { color-scheme: light dark; --bg: #faf8f4; --chip: #ffffff; --text: #161a23; --muted: #5b6170; --line: #dfd9cf; --accent: #a63d17; --on-accent: #ffffff; --ok: #2d6a45; --err: #a3261b; --focus: #161a23; }
@media (prefers-color-scheme: dark) { :root { --bg: #121316; --chip: #1c1e23; --text: #eceae6; --muted: #a5a6ac; --line: #34363d; --accent: #ec8a5f; --on-accent: #1a0c05; --ok: #86cf9e; --err: #f4907f; --focus: #eceae6; } }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; min-height: 100vh; padding: 72px 16px 32px; background: var(--bg); color: var(--text); font: 17px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 26rem; margin: 0 auto; }
/* One vertical rhythm: a page and each of its screens is a column, 16px between blocks (a hidden one takes none),
   8px from a heading to its lede and within a field, 24px before buttons and dividers, 32px under the brand. */
main, .screen, [data-others] { display: flex; flex-direction: column; gap: 16px; }
.brand { display: flex; align-items: center; gap: 8px; margin: 0 0 16px; font-size: 0.875rem; color: var(--muted); }
.brand b { color: var(--text); }
.mark { width: 24px; height: 24px; flex: none; }
.mark rect { fill: var(--accent); }
.mark path { fill: var(--bg); }
h1 { font-size: 1.875rem; line-height: 1.15; letter-spacing: -0.02em; margin: 0; }
h1:focus { outline: none; }
p { margin: 0; }
h1 + p { margin-top: -8px; }
.muted { color: var(--muted); font-size: 0.9375rem; }
.warn { color: var(--err); font-weight: 600; }
.i { width: 22px; height: 22px; }
.keys { margin: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; justify-items: center; }
.keys > .i { width: 18px; height: 18px; color: var(--muted); }
.key { width: 100%; display: flex; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 14px; background: var(--chip); font-size: 0.9375rem; line-height: 1.3; overflow-wrap: anywhere; }
.key > .i { flex: none; color: var(--muted); }
.key small { display: block; color: var(--muted); font-size: 0.8125rem; }
.key em { margin-left: auto; font-style: normal; font-size: 0.75rem; font-weight: 600; color: var(--muted); white-space: nowrap; }
.key.pick { border: 2px solid var(--accent); padding: 11px 13px; }
.key.pick > .i, .key.pick em { color: var(--accent); }
.key.next { border-style: dashed; background: none; }
.key.past { opacity: 0.6; }
.key.gone { border-style: dashed; background: none; color: var(--muted); }
.key.ok em, .key.ok > .i { color: var(--ok); }
/* The RP IDs tried on a sign-in (src/legacy-passkeys-page.ts): a key, or once it found none, a cross and a Retry.
   A list, not cards: lighter than the client's card above, so it reads as progress, not another party. */
.tries-why + .tries { margin-top: -8px; }
.tries { margin: 0; gap: 0; border: 1px solid var(--line); border-radius: 14px; overflow: hidden; }
.tries .key { border: 0; border-radius: 0; background: none; padding: 10px 14px; font-size: 0.9375rem; }
.tries .key + .key { border-top: 1px solid var(--line); }
.tries .key.pick { border: 0; padding: 10px 14px; background: var(--chip); }
.tries .key.pick b { color: var(--accent); }
.tries .key.gone { border-style: none; color: var(--muted); }
.tries .key.gone + .key, .tries .key + .key.gone { border-top: 1px solid var(--line); }
.tries .key > .i:nth-of-type(2), .tries .key.gone > .i:first-of-type { display: none; }
.tries .key.gone > .i:nth-of-type(2) { display: block; }
.tries .key .retry { margin-left: auto; font-size: 0.8125rem; min-width: 44px; min-height: 32px; }
.actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 8px; }
button { font: inherit; font-size: 1rem; font-weight: 600; border-radius: 999px; padding: 12px 22px; min-height: 48px; cursor: pointer; border: 1px solid var(--line); background: transparent; color: var(--text); }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
button.link { border: 0; padding: 0; min-height: 0; border-radius: 0; font-size: inherit; font-weight: 500; background: none; color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
button:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }
button:disabled { opacity: 0.6; cursor: default; }
/* The page's one message, errors and progress alike: a toast at the top, out of the flow, so it never moves the screen.
   The status itself is the box (no :has(), so an older browser hides an empty one too); the wrapper only places it.
   An error has the error colour and a dismiss button; progress ("Finding your account…") neither. Empty, it's gone. */
.toast { position: fixed; z-index: 1; top: 12px; left: 50%; translate: -50% 0; width: min(26rem, calc(100% - 32px)); pointer-events: none; }
.status { margin: 0; min-height: 48px; padding: 12px 16px; font-size: 0.9375rem; border: 1px solid var(--line); border-radius: 14px; background: var(--chip); box-shadow: 0 8px 24px rgb(0 0 0 / 0.2); pointer-events: auto; transition: opacity 0.15s, translate 0.15s; }
.status:empty { opacity: 0; translate: 0 -8px; pointer-events: none; box-shadow: none; }
.status.error { padding-right: 52px; border-color: var(--err); color: var(--err); font-weight: 600; }
.toast > button { position: absolute; top: 2px; right: 2px; width: 44px; min-height: 44px; padding: 0; border: 0; border-radius: 12px; color: var(--muted); pointer-events: auto; }
.status:not(.error) + button { display: none; }
.toast > button > .i { width: 18px; height: 18px; }
@media (prefers-reduced-motion: reduce) { .status { transition: none; } }
/* Data, as the server or the client gave it (a name, a host, an account): in the accent colour, apart from the page's own words. No box, so a value that wraps stays light. */
.v { color: var(--accent); }
.sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.switch { margin-top: 8px; }
code { font-size: 0.9em; }
.or { display: flex; align-items: center; gap: 12px; margin-top: 8px; color: var(--muted); font-size: 0.875rem; }
.or::before, .or::after { content: ""; flex: 1; border-top: 1px solid var(--line); }
.ways { display: grid; gap: 10px; }
.ways > button { width: 100%; }
/* A button with an icon before its label: both centred, side by side, wherever the button is. */
button:has(> .i) { display: inline-flex; align-items: center; justify-content: center; gap: 10px; }
button > .i { flex: none; }
.field { display: grid; gap: 8px; }
.field label, .field .label { font-size: 0.9375rem; font-weight: 600; }
.field .row { display: flex; gap: 8px; }
.field .row input { flex: 1; min-width: 0; }
input[type="text"] { font: inherit; font-size: 1rem; padding: 11px 14px; min-height: 48px; border-radius: 12px; border: 1px solid var(--line); background: var(--chip); color: var(--text); }
input[type="text"]:focus-visible { outline: 3px solid var(--focus); outline-offset: 1px; }
/* Ethereum's wallets: each one's own icon (EIP-6963), and WalletConnect's QR code and links. */
img.i { border-radius: 6px; }
.actions + [data-ethereum-none] { margin-top: -8px; }
.qr { width: min(100%, 16rem); padding: 8px; border-radius: 14px; background: #ffffff; line-height: 0; }
.qr svg { width: 100%; height: auto; }
.qr:empty { aspect-ratio: 1; background: var(--chip); border: 1px dashed var(--line); }
a.button { display: inline-flex; align-items: center; justify-content: center; font-size: 1rem; font-weight: 600; border-radius: 999px; padding: 12px 22px; min-height: 48px; text-decoration: none; border: 1px solid var(--accent); background: var(--accent); color: var(--on-accent); }
a.button:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }
@media (max-width: 30rem) { h1 { font-size: 1.625rem; } .actions button, .actions a.button { flex: 1 1 100%; } }
`;

/** The icons the pages draw: inline SVG, which the page's CSP allows (no image requests). */
const ICONS = {
	key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3 20 3m-3 3 2.5 2.5M14.5 8.5l2 2"/>',
	check: '<circle cx="12" cy="12" r="9"/><path d="m8 12.4 2.8 2.8L16 10"/>',
	search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.4-4.4M8.8 11h4.4"/>',
	down: '<path d="M12 5v14m-5-5 5 5 5-5"/>',
	eth: '<path d="M12 2 5 12.3 12 16l7-3.7z"/><path d="m5 13.8 7 8.2 7-8.2-7 3.7z"/>',
	sky: '<path d="M12 11.2C10.6 8.5 6.9 3.4 3.6 2.9 2.4 2.7 2 3.6 2 5.2c0 1 .5 5.4.8 6.3 1 3.2 4.3 3.9 7.3 3.4-4.4.7-5.5 3.2-3.1 5.7 4.6 4.7 6.6-1.2 7-2.6l.1-.3.1.3c.4 1.4 2.4 7.3 7 2.6 2.4-2.5 1.3-5-3.1-5.7 3 .5 6.3-.2 7.3-3.4.3-.9.8-5.3.8-6.3 0-1.6-.4-2.5-1.6-2.3-3.3.5-7 5.6-8.4 8.3z"/>',
	miss: '<circle cx="12" cy="12" r="9"/><path d="m9.2 9.2 5.6 5.6m0-5.6-5.6 5.6"/>',
	x: '<path d="M6 6l12 12M18 6 6 18"/>',
	qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v.01M14 20v.01M17 20h4v-3"/>',
} as const;

export function icon(name: keyof typeof ICONS): string {
	return `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
}

/** The line at the top of every page: the server's mark, its title and its host (both already escaped). */
export function brand(title: string, host: string): string {
	return `<header class="brand"><svg class="mark" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="8"/><path d="M8.5 8h11a2.5 2.5 0 0 1 2.5 2.5v6a2.5 2.5 0 0 1-2.5 2.5H14l-4.5 3.5V19h-1A2.5 2.5 0 0 1 6 16.5v-6A2.5 2.5 0 0 1 8.5 8z"/></svg><span><b>${title}</b> ${host}</span></header>`;
}

/**
 * A chip as the device's passkey sheet lists a passkey or a client: an
 * icon, a name, a note, and a tag (all markup, already escaped). `kind`
 * is its look: `pick` (choose this), `next`, `past`, `gone`, `ok`.
 */
export function chip(options: { icon: keyof typeof ICONS; name: string; note: string; tag?: string; kind?: string }): string {
	return `<div class="key${options.kind ? ` ${options.kind}` : ""}">${icon(options.icon)}<span><b>${options.name}</b><small>${options.note}</small></span>${options.tag ? `<em>${options.tag}</em>` : ""}</div>`;
}

/** Chips in a column, with an arrow between each; `label` says what they show to a screen reader. */
export function chips(label: string, items: string[]): string {
	return `<div class="keys" role="img" aria-label="${label}">${items.join(icon("down"))}</div>`;
}

/**
 * What every passkey page script shares: `$`, `status` (the live region),
 * the option parsers, `credentialJson`, `post` (same origin, JSON, no
 * cookies) and `busy`.
 */
export const PAGE_HELPERS = `
const $ = (id) => document.getElementById(id);
// The toast: a problem (\`status\`, dismissable) or guidance while something is under way (\`hint\`); empty, it's gone.
const say = (text, kind) => { $("status").className = text ? "status " + kind : "status"; $("status").textContent = text; };
const status = (text) => say(text, "error");
const hint = (text) => say(text, "hint");
const fromB64 = (text) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
// Binary data, whichever realm made it: a password manager's ArrayBuffer fails \`instanceof\` here.
const isBinary = (value) => ArrayBuffer.isView(value) || Object.prototype.toString.call(value) === "[object ArrayBuffer]";
const toB64 = (value) => {
	const bytes = ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};
function requestOptions(json) {
	if (PublicKeyCredential.parseRequestOptionsFromJSON) return PublicKeyCredential.parseRequestOptionsFromJSON(json);
	return { ...json, challenge: fromB64(json.challenge), allowCredentials: (json.allowCredentials || []).map((c) => ({ ...c, id: fromB64(c.id) })) };
}
function creationOptions(json) {
	if (PublicKeyCredential.parseCreationOptionsFromJSON) return PublicKeyCredential.parseCreationOptionsFromJSON(json);
	return { ...json, challenge: fromB64(json.challenge), user: { ...json.user, id: fromB64(json.user.id) }, excludeCredentials: (json.excludeCredentials || []).map((c) => ({ ...c, id: fromB64(c.id) })) };
}
// The credential's own fields, each read on its own: a password manager's credential (1Password's in
// Firefox, notably) may throw from one, hide it behind a getter, or deny access after a while.
function readCredential(credential) {
	const read = (property, getter) => {
		try { const value = property(); if (value !== undefined && value !== null) return value; } catch {}
		try { const value = getter ? getter() : undefined; return value === null ? undefined : value; } catch { return undefined; }
	};
	const r = read(() => credential.response) || {};
	const response = {};
	const put = (key, value) => { if (isBinary(value)) response[key] = toB64(value); };
	put("clientDataJSON", read(() => r.clientDataJSON));
	put("attestationObject", read(() => r.attestationObject));
	put("authenticatorData", read(() => r.authenticatorData, () => r.getAuthenticatorData()));
	put("signature", read(() => r.signature));
	put("userHandle", read(() => r.userHandle));
	put("publicKey", read(() => undefined, () => r.getPublicKey()));
	const algorithm = read(() => undefined, () => r.getPublicKeyAlgorithm());
	if (typeof algorithm === "number") response.publicKeyAlgorithm = algorithm;
	const transports = read(() => undefined, () => r.getTransports());
	if (Array.isArray(transports)) response.transports = [...transports];
	const rawId = read(() => credential.rawId);
	const id = read(() => credential.id) || (isBinary(rawId) ? toB64(rawId) : "");
	const attachment = read(() => credential.authenticatorAttachment);
	const extensions = read(() => credential.getClientExtensionResults());
	const convert = (entry) => isBinary(entry) ? toB64(entry) : Array.isArray(entry) ? entry.map(convert) : entry && typeof entry === "object" ? Object.fromEntries(Object.entries(entry).map(([key, inner]) => [key, convert(inner)])) : entry;
	return { id, rawId: isBinary(rawId) ? toB64(rawId) : id, type: "public-key", response, clientExtensionResults: extensions && typeof extensions === "object" ? convert(extensions) : {}, ...(attachment ? { authenticatorAttachment: attachment } : {}) };
}
// The credential in WebAuthn JSON: its toJSON() where that agrees with its own fields, else the
// fields (a password manager's toJSON may throw, or encode them another way), as apron-web does.
function credentialJson(credential) {
	const fields = readCredential(credential);
	let json;
	try {
		if (typeof credential.toJSON !== "function") return fields;
		json = credential.toJSON();
	} catch { return fields; }
	if (!json || typeof json !== "object" || !json.response || typeof json.response !== "object") return fields;
	for (const key of ["clientDataJSON", "attestationObject", "authenticatorData", "signature", "userHandle"]) {
		if (typeof fields.response[key] === "string" && json.response[key] !== fields.response[key]) return fields;
	}
	if (fields.rawId && json.rawId !== fields.rawId) return fields;
	if (!json.clientExtensionResults || typeof json.clientExtensionResults !== "object") return { ...json, clientExtensionResults: fields.clientExtensionResults };
	return json;
}

async function post(path, body) {
	try {
		const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), credentials: "omit" });
		const json = await response.json().catch(() => ({}));
		if (!response.ok) return { error: json.error || "Something went wrong. Try again.", unknownCredential: json.unknown_credential === true };
		return json;
	} catch {
		return { error: "Could not reach the server. Check your connection and try again.", network: true };
	}
}
// A finish, sent again while the server couldn't be reached: the passkey is already made, and the
// server answers the same finish again with its first answer (one that was lost on the way).
async function finish(body) {
	let result = await post(${JSON.stringify(PAGE_FINISH_PATH)}, body);
	for (let wait = 1_000; result.network && wait <= 4_000; wait *= 2) {
		await new Promise((resolve) => setTimeout(resolve, wait));
		result = await post(${JSON.stringify(PAGE_FINISH_PATH)}, body);
	}
	return result;
}
function busy(on) { for (const button of document.querySelectorAll("button:not([data-dismiss])")) button.disabled = on; }
`;

/**
 * The page's script: prepares the screen's ceremony as it shows (so the
 * click that the browser needs goes straight to the passkey prompt), runs
 * it, sends the credential to the server, and goes back to the client with
 * the code. On `/oauth/authorize`, "Create an account" runs a new passkey's
 * ceremony instead, begun on its click. Cancel goes back with
 * `error=access_denied`. A sign-in with a passkey no account here has stays
 * on the page, and asks the device to drop that passkey.
 */
const SCRIPT = `
"use strict";
const config = JSON.parse(document.getElementById("config").textContent);
${PAGE_HELPERS}
const primary = config.start === "login" ? "login" : "register";
let prepared = null;
let preparing = null;
let refreshes = 0;

function prepare(action) {
	prepared = null;
	const mine = { action };
	preparing = mine;
	// \`/oauth/authorize\`'s new account is named on the page (its \`register\` screen).
	const named = config.page === "authorize" && action === "register" && $("register-name") ? { name: $("register-name").value.trim() } : {};
	mine.done = post(${JSON.stringify(PAGE_BEGIN_PATH)}, { page: config.page, query: config.query, action, ...named }).then((result) => {
		if (preparing !== mine) return;
		preparing = null;
		if (result.error) { status(result.error); return; }
		const held = { action, options: result, at: Date.now() };
		prepared = held;
		// Begun again before it is too old to use, so a later tap still goes straight to the prompt (for half an hour).
		if (refreshes < 5) setTimeout(() => { if (prepared === held) { refreshes++; prepare(action); } }, ${PAGE_PREPARED_FRESH_MS});
	});
	return mine.done;
}

// A passkey no account here has, such as one made here whose sign-up was
// never finished: the device may hide or remove it. Its ID is the one the
// device just used, never one from the server.
function forget(rpId, credentialId) {
	try {
		if (PublicKeyCredential.signalUnknownCredential) PublicKeyCredential.signalUnknownCredential({ rpId, credentialId }).catch(() => {});
	} catch {}
}


async function passkey(action) {
	status("");
	if (!window.PublicKeyCredential || !navigator.credentials) { status("This browser cannot use passkeys."); return; }
	// One begun so long ago that it could expire before the passkey is back: begun again.
	if (prepared && Date.now() - prepared.at > ${PAGE_PREPARED_FRESH_MS}) prepared = null;
	if (!prepared || prepared.action !== action) {
		busy(true);
		await (preparing && preparing.action === action ? preparing.done : prepare(action));
		busy(false);
		if (!prepared || prepared.action !== action) return;
	}
	const options = prepared.options;
	prepared = null;
	busy(true);
	let credential;
	try {
		credential = action === "login"
			? await navigator.credentials.get({ publicKey: requestOptions(options.public_key) })
			: await navigator.credentials.create({ publicKey: creationOptions(options.public_key) });
	} catch (error) {
		busy(false);
		status(error && error.name === "NotAllowedError" ? "No passkey was used. Try again when you're ready." : "Your browser could not use a passkey" + (error && error.message ? ": " + error.message : "."));
		prepare(primary);
		return;
	}
	const result = await finish({ challenge_id: options.challenge_id, credential: credentialJson(credential) });
	if (result.unknownCredential && action === "login") forget(options.public_key.rpId, credential.id);
	if (result.error) { busy(false); status(result.error); prepare(primary); return; }
	location.assign(result.redirect);
}

for (const button of document.querySelectorAll("[data-passkey]")) button.addEventListener("click", () => {
	const action = button.dataset.passkey || primary;
	if (action === "register" && config.page === "authorize" && $("register-name") && !$("register-name").value.trim()) { status("Enter a display name."); $("register-name").focus(); return; }
	passkey(action);
});
for (const button of document.querySelectorAll("[data-cancel]")) button.addEventListener("click", () => { busy(true); location.assign(config.deny); });
// With AUTH_PASSKEY_LEGACY_RP_ID, the page's sign-in button is the legacy script's, which prepares its own ceremony.
if (document.querySelector('[data-passkey=""]')) prepare(primary);
// Dismiss, then focus back on the screen (the button itself is gone): its first control that shows.
for (const button of document.querySelectorAll("[data-dismiss]")) button.addEventListener("click", () => {
	status("");
	const next = [...document.querySelectorAll("main input, main button")].find((control) => control.offsetParent !== null && !control.disabled);
	if (next) next.focus();
});
`;

/**
 * `/oauth/authorize`'s own script, after the passkey page's: its screens
 * (`screen`), a new account's name before its passkey, Sign-In with
 * Ethereum through the browser's wallet (EIP-1193; a choice of them where
 * several announce themselves, EIP-6963) or, with a WalletConnect project
 * ID, a wallet on another device, Bluesky by handle (the page goes on to the
 * account's own sign-in server), and a new account's name for either.
 */
/** Where `authorizeScript` puts `WALLETCONNECT_SCRIPT`, or nothing. */
const WALLETCONNECT_SLOT = "/* walletconnect */";

/**
 * The WalletConnect part of `/oauth/authorize`'s script, inside it
 * (`authorizeScript`): only on a page with a project ID, which alone loads
 * `/oauth/wallet-connect.js`.
 */
const WALLETCONNECT_SCRIPT = `
// WalletConnect (AUTH_SIWE_WALLETCONNECT_PROJECT_ID): a wallet on another device, or in an app on this one.
// Its script (browser/wallet-connect.ts) is the server's own, loaded with this page's nonce when first needed.
const nonce = document.currentScript ? document.currentScript.nonce : "";
let walletConnectScript = null;
// An error whose message the page shows as it is.
const pageError = (text) => Object.assign(new Error(text), { page: true });
function loadWalletConnect() {
	if (window.apronWalletConnect) return Promise.resolve(window.apronWalletConnect);
	if (!walletConnectScript) walletConnectScript = new Promise((resolve, reject) => {
		const script = document.createElement("script");
		script.src = "/oauth/wallet-connect.js";
		script.nonce = nonce;
		script.onload = () => window.apronWalletConnect ? resolve(window.apronWalletConnect) : reject(pageError("WalletConnect couldn't start."));
		script.onerror = () => { walletConnectScript = null; reject(pageError("WalletConnect couldn't load.")); };
		document.head.append(script);
	});
	return walletConnectScript;
}
// The attempt the screen shows; Back drops it, and a wallet that answers later is let go.
let attempt = null;
let pairing = "";
async function walletConnect() {
	const mine = {};
	attempt = mine;
	pairing = "";
	$("wc-title").textContent = "Connect your wallet";
	$("wc-qr").replaceChildren();
	$("wc-qr").hidden = false;
	$("wc-open").hidden = true;
	$("wc-open").textContent = "Open wallet app";
	document.querySelector("[data-wc-copy]").hidden = true;
	screen("walletconnect");
	hint("Loading…");
	// The relay retries a refused connection (a wrong project ID, say) for ever: say so after a while.
	const slow = setTimeout(() => { if (attempt === mine && !pairing) { $("wc-qr").hidden = true; status("WalletConnect couldn't start."); } }, 20_000);
	let connected;
	try {
		const library = await loadWalletConnect();
		connected = await library.connect({
			projectId: config.walletConnect.projectId,
			metadata: { name: config.walletConnect.name, description: "Sign in to " + config.walletConnect.name, url: location.origin, icons: [] },
			onUri: (uri) => {
				if (attempt !== mine) return;
				clearTimeout(slow);
				pairing = uri;
				$("wc-qr").innerHTML = library.qrSvg(uri);
				$("wc-qr").hidden = false;
				$("wc-open").href = uri;
				$("wc-open").hidden = false;
				document.querySelector("[data-wc-copy]").hidden = false;
				hint("");
			},
		});
	} catch (error) {
		clearTimeout(slow);
		if (attempt !== mine) return;
		$("wc-qr").hidden = true;
		status(rejected(error) ? "The wallet didn't connect." : error && error.page ? error.message : "WalletConnect couldn't connect" + (error && error.message ? ": " + error.message : "."));
		return;
	}
	if (attempt !== mine) { connected.close(); return; }
	// Connected: the wallet now asks to sign, which may need it opened again on this device.
	const name = connected.peer.name || "your wallet";
	$("wc-qr").hidden = true;
	document.querySelector("[data-wc-copy]").hidden = true;
	if (connected.peer.link) {
		$("wc-open").href = connected.peer.link;
		$("wc-open").textContent = "Open " + name;
	} else $("wc-open").hidden = true;
	$("wc-title").textContent = "Continue in " + name;
	// A wallet on another device may never answer: Back stays usable, and lets it go.
	mine.close = connected.close;
	const signing = signIn(connected, "", () => attempt === mine);
	document.querySelector("[data-wc-back]").disabled = false;
	await signing;
	connected.close();
	if (attempt !== mine) return;
	attempt = null;
	// A link stays usable while the page waits on the wallet; busy() only reaches buttons.
	$("wc-open").hidden = true;
}
if ($("walletconnect")) {
	document.querySelector("[data-wc-back]").addEventListener("click", () => {
		if (attempt && attempt.close) attempt.close();
		attempt = null;
		busy(false);
		hint("");
		screen("first");
	});
	document.querySelector("[data-wc-copy]").addEventListener("click", () => {
		if (!pairing || !navigator.clipboard) return;
		navigator.clipboard.writeText(pairing).then(() => hint("Link copied."), () => status("Couldn't copy the link."));
	});
}
for (const button of document.querySelectorAll("[data-walletconnect]")) button.addEventListener("click", walletConnect);
`;

const AUTHORIZE_SCRIPT = `
"use strict";
(() => {
const config = JSON.parse(document.getElementById("config").textContent);
${PAGE_HELPERS}
// Shows the screen \`id\` in place of the rest, keeping the brand line.
function screen(id) {
	const target = $(id);
	for (const element of target.parentElement.children) if (element !== target && !element.classList.contains("brand") && element.tagName !== "SCRIPT") element.hidden = true;
	target.hidden = false;
	status("");
	const field = target.querySelector("input");
	if (field) field.focus(); else target.querySelector("h1").focus();
}
let ticket = config.create ? config.create.ticket : null;
function create(account) {
	ticket = account.ticket;
	// The username, where the sign-in's own name makes it; else the server picks one from the name.
	$("create-username").hidden = !account.userId;
	$("create-user-id").textContent = account.userId ? "@" + account.userId : "";
	$("create-name").value = account.name || "";
	screen("create");
	$("create-name").select();
}
// Where a sign-in goes next: back to the client with its code, or a new account's name.
function outcome(result) {
	if (result.error) { busy(false); status(result.error); return; }
	if (result.create) { busy(false); create(result.create); return; }
	location.assign(result.redirect);
}

// The browser's wallets. Each announces itself (EIP-6963), with its name and icon; a browser
// whose wallets don't has at most one, \`window.ethereum\`. Some announce late, so each is kept as it comes.
const announced = new Map();
window.addEventListener("eip6963:announceProvider", (event) => {
	const detail = event.detail;
	if (!detail || !detail.provider || typeof detail.provider.request !== "function") return;
	const info = detail.info || {};
	announced.set(typeof info.uuid === "string" ? info.uuid : "wallet-" + announced.size, {
		name: typeof info.name === "string" && info.name.trim() ? info.name.trim().slice(0, 64) : "Browser wallet",
		icon: typeof info.icon === "string" && info.icon.startsWith("data:image/") ? info.icon : "",
		provider: detail.provider,
	});
	availability();
});
function browserWallets() {
	if (announced.size) return [...announced.values()];
	return window.ethereum && typeof window.ethereum.request === "function" ? [{ name: "Browser wallet", icon: "", provider: window.ethereum }] : [];
}
// Without a wallet here or WalletConnect, "Continue with Ethereum" says so before it is pressed; once pressed,
// the toast says it at more length, so the note gives way while the toast holds that message.
const NO_WALLET = "No Ethereum wallet was found in this browser. Unlock or install one, or open this page in your wallet's browser.";
function availability() {
	const none = !browserWallets().length && !config.walletConnect;
	for (const note of document.querySelectorAll("[data-ethereum-none]")) note.hidden = !none || $("status").textContent === NO_WALLET;
}
window.dispatchEvent(new Event("eip6963:requestProvider"));
availability();
// A wallet that puts \`window.ethereum\` after the page has loaded.
setTimeout(availability, 1000);

const toHex = (text) => "0x" + Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, "0")).join("");
const rejected = (error) => !!error && (error.code === 4001 || error.code === 5000 || /reject/i.test(String(error.message || "")));
// Signs in with \`wallet\`, an EIP-1193 provider: its account, its chain, and the server's message signed.
// Once \`wanted()\` is false (the person went back), a late answer is let go.
async function signIn(wallet, waiting, wanted = () => true) {
	busy(true);
	hint(waiting === undefined ? "Continue in your wallet." : waiting);
	try {
		const accounts = await wallet.request({ method: "eth_requestAccounts" });
		const address = Array.isArray(accounts) ? accounts[0] : undefined;
		const chainId = await wallet.request({ method: "eth_chainId" });
		if (!wanted()) return;
		const begun = await post(${JSON.stringify(ETHEREUM_BEGIN_PATH)}, { query: config.query, address, chain_id: chainId });
		if (!wanted()) return;
		if (begun.error) { busy(false); status(begun.error); return; }
		const signature = await wallet.request({ method: "personal_sign", params: [toHex(begun.message), address] });
		if (!wanted()) return;
		hint("Checking the signature…");
		const result = await post(${JSON.stringify(ETHEREUM_FINISH_PATH)}, { challenge_id: begun.challenge_id, signature });
		if (!wanted()) return;
		outcome(result);
	} catch (error) {
		if (!wanted()) return;
		busy(false);
		status(rejected(error) ? "The wallet didn't sign in. Try again when you're ready." : "Your wallet couldn't sign in" + (error && error.message ? ": " + error.message : "."));
	}
}
// "Continue with Ethereum": the one wallet there is, or a choice of them.
function ethereum() {
	status("");
	const wallets = browserWallets();
	if (!wallets.length && !config.walletConnect) { status(NO_WALLET); availability(); return; }
	if (!wallets.length) { walletConnect(); return; }
	if (wallets.length === 1 && !config.walletConnect) { signIn(wallets[0].provider); return; }
	const list = $("wallet-list");
	for (const button of list.querySelectorAll("[data-wallet]")) button.remove();
	const last = list.querySelector("[data-walletconnect]");
	for (const wallet of wallets) {
		const button = document.createElement("button");
		button.type = "button";
		button.dataset.wallet = "";
		if (wallet.icon) {
			const image = document.createElement("img");
			image.className = "i";
			image.alt = "";
			image.src = wallet.icon;
			button.append(image);
		} else button.insertAdjacentHTML("beforeend", ${JSON.stringify(icon("eth"))});
		button.append(wallet.name);
		button.addEventListener("click", () => signIn(wallet.provider, "Continue in " + wallet.name + "."));
		list.insertBefore(button, last);
	}
	screen("wallets");
}

${WALLETCONNECT_SLOT}
async function bluesky() {
	const handle = $("bluesky-handle").value.trim();
	if (!handle) { status("Enter your Bluesky handle."); $("bluesky-handle").focus(); return; }
	busy(true);
	hint("Finding your account…");
	const result = await post(${JSON.stringify(BLUESKY_BEGIN_PATH)}, { query: config.query, handle });
	if (result.error) { busy(false); status(result.error); $("bluesky-handle").focus(); return; }
	location.assign(result.redirect);
}
async function finishCreate() {
	const name = $("create-name").value.trim();
	if (!name) { status("Enter a display name."); $("create-name").focus(); return; }
	busy(true);
	outcome(await post(${JSON.stringify(CREATE_ACCOUNT_PATH)}, { ticket, name }));
}

for (const button of document.querySelectorAll("[data-ethereum]")) button.addEventListener("click", ethereum);
for (const button of document.querySelectorAll("[data-bluesky]")) button.addEventListener("click", () => { $("bluesky-field").hidden = false; $("bluesky-handle").focus(); });
for (const button of document.querySelectorAll("[data-bluesky-go]")) button.addEventListener("click", bluesky);
if ($("bluesky-handle")) $("bluesky-handle").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); bluesky(); } });
for (const button of document.querySelectorAll("[data-screen]")) button.addEventListener("click", () => screen(button.dataset.screen));
for (const button of document.querySelectorAll("[data-other]")) button.addEventListener("click", () => {
	const others = button.closest("p").nextElementSibling;
	others.hidden = false;
	button.closest("p").hidden = true;
	const first = others.querySelector("button");
	if (first) first.focus();
});
if (config.provider === "bluesky" && $("bluesky-handle") && !$("bluesky-field").hidden && !config.create) $("bluesky-handle").focus();
for (const button of document.querySelectorAll("[data-create]")) button.addEventListener("click", finishCreate);
if ($("create-name")) $("create-name").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); finishCreate(); } });
if ($("register-name")) $("register-name").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); document.querySelector('#register [data-passkey="register"]').click(); } });
// Dismissed (SCRIPT's handler, which runs first, has emptied the toast): the wallet note comes back where it applies.
for (const button of document.querySelectorAll("[data-dismiss]")) button.addEventListener("click", availability);
if (config.create) create(config.create);
if (config.notice) status(config.notice);
})();
`;

/** `/oauth/authorize`'s script, with WalletConnect's part where the page offers it. */
function authorizeScript(walletConnect: boolean): string {
	return AUTHORIZE_SCRIPT.replace(WALLETCONNECT_SLOT, () => walletConnect ? WALLETCONNECT_SCRIPT : "");
}

/** A sign-in page, ready for `navigator.credentials` on the server's origin. */
export function renderSignInPage(view: SignInPageView, nonce: string): string {
	const e = escapeHtml;
	// Data, as given (a name, a host, an account), set apart from the page's own words.
	const v = (text: string) => `<span class="v">${e(text)}</span>`;
	const who = v(view.who);
	// One line: "Unverified app." where the client isn't recognised, then "Only continue if …", which the legacy checklist hides.
	const onlyContinue = "Only continue if you started this sign-in.";
	const caution = view.recognised ? `<p class="muted" data-only-continue>${onlyContinue}</p>`
		: `<p class="muted"><span class="warn">Unverified app.</span> <span data-only-continue>${onlyContinue}</span></p>`;
	const cancel = `<button type="button" data-cancel>Cancel</button>`;
	// The page's toast: its status (a live region, always rendered so it is heard) and, for an error, Dismiss. Outside
	// <main>, so no screen hides it.
	const toast = `<div class="toast"><p id="status" class="status" role="status" aria-live="polite"></p><button type="button" data-dismiss aria-label="Dismiss">${icon("x")}</button></div>`;
	// With AUTH_PASSKEY_LEGACY_RP_ID, a "Continue with passkey" that finds either kind, and the upgrade after an old one.
	const legacy = view.legacyRpId ? legacyPageParts({ legacyRpId: view.legacyRpId, rpId: view.rpId ?? view.host, host: view.host, title: view.title }, e, { begin: PAGE_BEGIN_PATH, finish: PAGE_FINISH_PATH }, nonce) : undefined;
	const signIn = legacy?.button ?? `<button type="button" class="primary" data-passkey>Continue with passkey</button>`;
	const account = view.account ? `${view.account.name} (@${view.account.userId})` : "";
	const authorize = view.page === "authorize";
	const maxName = view.maxName ? ` maxlength="${view.maxName}"` : "";
	// `/oauth/authorize`'s other sign-ins, under the passkey's buttons; or, where the client's user chose one
	// (`provider`), that one first and the rest, the passkey's included, under "Other ways to sign in".
	// Without passkeys (AUTH_PASSKEY_PAGE off), the other ways alone, side by side.
	const offered = { passkey: !authorize || view.ways?.passkey !== false, ethereum: authorize && !!view.ways?.ethereum, bluesky: authorize && !!view.ways?.bluesky };
	const chosen = authorize && view.provider && offered[view.provider] ? view.provider : undefined;
	// Ethereum without a wallet in this browser and without WalletConnect: said before the click, under the button (the script shows it).
	const noWallet = `<p class="muted" data-ethereum-none hidden>No wallet found in this browser.</p>`;
	// Bluesky's handle field: opened among the other ways, with its Continue beside it; leading (`provider`), above the screen's own buttons.
	const handleInput = `<input id="bluesky-handle" type="text" inputmode="url" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="alice.bsky.social" maxlength="256">`;
	const blueskyField = (leads: boolean) => `<div id="bluesky-field" class="field"${leads ? "" : " hidden"}><label for="bluesky-handle">Bluesky handle</label>${leads ? handleInput : `<div class="row">${handleInput}<button type="button" class="primary" data-bluesky-go>Continue</button></div>`}</div>`;
	const wayButtons = (passkey: string) => [
		offered.passkey && chosen && chosen !== "passkey" ? passkey.replace(' class="primary"', "") : "",
		offered.ethereum && chosen !== "ethereum" ? `<button type="button" data-ethereum>${icon("eth")}Continue with Ethereum</button>\n${noWallet}` : "",
		offered.bluesky && chosen !== "bluesky" ? `<button type="button" data-bluesky>${icon("sky")}Continue with Bluesky</button>\n${blueskyField(false)}` : "",
	].filter(Boolean).join("\n");
	const waysBlock = (passkey: string) => {
		const buttons = wayButtons(passkey);
		return buttons ? `<div class="or">or</div>\n<div class="ways">\n${buttons}\n</div>` : "";
	};
	/** A first screen's actions: the passkey's button (`passkey`) and Cancel, the other ways, and `tail`; the chosen way first where there is one. */
	const firstActions = (passkey: string, tail: string) => {
		if (!offered.passkey) tail = "";
		if (!chosen && !offered.passkey) return `<div class="ways">\n${wayButtons(passkey)}\n</div>\n<div class="actions">${cancel}</div>`;
		if (!chosen) return `<div class="actions">${passkey}${cancel}</div>\n${waysBlock(passkey)}${tail}`;
		const lead = chosen === "passkey" ? `<div class="actions">${passkey}${cancel}</div>`
			: chosen === "ethereum" ? `<div class="actions"><button type="button" class="primary" data-ethereum>${icon("eth")}Continue with Ethereum</button>${cancel}</div>\n${noWallet}`
			: `${blueskyField(true)}\n<div class="actions"><button type="button" class="primary" data-bluesky-go>Continue</button>${cancel}</div>`;
		const others = `${waysBlock(passkey)}${chosen === "passkey" ? "" : tail}`;
		return `${lead}${chosen === "passkey" ? tail : ""}${others ? `\n<p class="muted switch"><button type="button" class="link" data-other>Other ways to sign in</button></p>\n<div data-others hidden>${others}</div>` : ""}`;
	};
	// `/oauth/authorize`'s screens after the first: a new account's name before its passkey, and before an external sign-in's.
	const more = authorize ? `${offered.passkey ? `<div id="register" class="screen" hidden>
<h1 tabindex="-1">Create your account</h1>
<div class="field"><label for="register-name">Display name</label><input id="register-name" type="text" autocomplete="nickname"${maxName}><p class="muted">You can change it later.</p></div>
<div class="actions"><button type="button" class="primary" data-passkey="register">Create passkey</button><button type="button" data-screen="first">Back</button></div>
</div>` : ""}
<div id="create" class="screen" hidden>
<h1 tabindex="-1">Create your account</h1>
<div class="field" id="create-username" hidden><span class="label">Username</span><span><span class="v" id="create-user-id"></span></span></div>
<div class="field"><label for="create-name">Display name</label><input id="create-name" type="text" autocomplete="nickname"${maxName}><p class="muted">You can change it later.</p></div>
<div class="actions"><button type="button" class="primary" data-create>Create account</button>${cancel}</div>
</div>${offered.ethereum ? `
<div id="wallets" class="screen" hidden>
<h1 tabindex="-1">Choose a wallet</h1>
<div class="ways" id="wallet-list">${view.walletConnect ? `<button type="button" data-walletconnect>${icon("qr")}WalletConnect</button>` : ""}</div>
<div class="actions"><button type="button" data-screen="first">Back</button></div>
</div>` : ""}${offered.ethereum && view.walletConnect ? `
<div id="walletconnect" class="screen" hidden>
<h1 tabindex="-1" id="wc-title">Connect your wallet</h1>
<div class="qr" id="wc-qr" role="img" aria-label="WalletConnect QR code"></div>
<div class="actions"><a class="button" id="wc-open" hidden>Open wallet app</a><button type="button" data-wc-copy hidden>Copy link</button><button type="button" data-wc-back>Back</button></div>
</div>` : ""}` : "";
	const screens = {
		// `/oauth/authorize` is always this screen, with a new account's passkey besides.
		login: `<h1>Sign in to ${v(view.title)} on ${v(view.client)}?</h1>
<p>It can read and send messages as you.</p>
${caution}
${legacy ? legacy.tries : ""}
${authorize ? firstActions(signIn, `<p class="muted switch">New here? <button type="button" class="link" data-screen="register">Create an account</button></p>`) : `<div class="actions">${signIn}${cancel}</div>`}`,
		register: `<h1>Join ${v(view.title)} on ${v(view.client)}?</h1>
<p>It can read and send messages as you.</p>
${caution}
<div class="actions"><button type="button" class="primary" data-passkey>Create passkey</button>${cancel}</div>`,
		add: authorize ? `<h1>Add a sign-in</h1>
<p>${who} wants to add a sign-in to ${v(account)}.</p>
${caution}
${firstActions(`<button type="button" class="primary" data-passkey>Create passkey</button>`, "")}` : `<h1>Add a passkey</h1>
<p>${who} wants to add a passkey to ${v(account)}.</p>
${caution}
<div class="actions"><button type="button" class="primary" data-passkey>Create passkey</button>${cancel}</div>`,
	};
	const pageTitle = view.start === "add" ? (authorize ? "Add a sign-in" : "Add a passkey") : view.start === "create" ? "Create your account" : view.start === "register" ? `Join ${view.title}` : `Sign in to ${view.title}`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${e(pageTitle)}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
${brand(e(view.title), e(view.host))}
${authorize ? `<div id="first" class="screen"${view.start === "create" ? " hidden" : ""}>${screens[view.start === "create" ? "login" : view.start]}</div>` : screens[view.start as "login" | "register" | "add"]}
${more}
${legacy?.screen ?? ""}
<noscript><p>This page needs JavaScript to sign you in.</p></noscript>
</main>
${toast}
<script type="application/json" id="config">${scriptJson({
		page: view.page, start: view.start, query: view.query, deny: view.deny, ...(view.first ? { first: view.first } : {}),
		...(view.legacyRpId ? { names: { login: view.rpId ?? view.host, legacy: view.legacyRpId } } : {}),
		...(view.create ? { create: view.create } : {}), ...(view.notice ? { notice: view.notice } : {}), ...(view.provider ? { provider: view.provider } : {}),
		...(offered.ethereum && view.walletConnect ? { walletConnect: { projectId: view.walletConnect.projectId, name: view.title } } : {}),
	})}</script>
<script nonce="${nonce}">${SCRIPT}</script>
${authorize ? `<script nonce="${nonce}">${authorizeScript(offered.ethereum && view.walletConnect !== undefined)}</script>` : ""}
${legacy?.script ?? ""}
</body>
</html>`;
}

/** A page for a request that cannot go on: shown here, never redirected (the return address may not be safe). */
export function renderErrorPage(title: string, message: string, nonce: string, server?: { title: string; host: string }): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
${server ? brand(escapeHtml(server.title), escapeHtml(server.host)) : ""}
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
<p class="muted">Close this window and start again from the app.</p>
</main>
</body>
</html>`;
}
