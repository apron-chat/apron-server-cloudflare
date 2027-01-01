/*
 * Requests to other hosts, for the sign-in pages: an account's Bluesky
 * servers (atproto.ts) and Ethereum's JSON-RPC endpoint and ENS gateways
 * (ethereum.ts). Each goes only to a public `https` name, follows no
 * redirect, and reads a bounded answer.
 */

/** `fetch`, or a stand-in for it in tests. */
export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** Top-level names that are never public (atproto.com/specs/handle; RFC 6761, 6762, 7686, 9476). */
export const DISALLOWED_TLDS = new Set(["alt", "arpa", "example", "internal", "invalid", "local", "localhost", "onion"]);

/** `value` as an `https` URL on a public domain name (never an IP address or a local name), or undefined. */
export function publicHttpsUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 2_048) return undefined;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" || url.username || url.password || url.hash) return undefined;
	const host = url.hostname.toLowerCase();
	if (!/[a-z]/.test(host.slice(host.lastIndexOf(".") + 1)) || host.startsWith("[") || !host.includes(".")) return undefined;
	if (DISALLOWED_TLDS.has(host.slice(host.lastIndexOf(".") + 1))) return undefined;
	return url.href;
}

/** A response's body as text, or undefined past `limit` bytes. */
export async function boundedText(response: Response, limit: number): Promise<string | undefined> {
	const bytes = await boundedBytes(response, limit);
	return bytes && new TextDecoder().decode(bytes);
}

/** A response's body, or undefined past `limit` bytes. */
export async function boundedBytes(response: Response, limit: number): Promise<Uint8Array | undefined> {
	if (Number(response.headers.get("Content-Length") ?? 0) > limit) return undefined;
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array(0);
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel().catch(() => {});
			return undefined;
		}
		chunks.push(value);
	}
	const joined = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		joined.set(chunk, at);
		at += chunk.byteLength;
	}
	return joined;
}
