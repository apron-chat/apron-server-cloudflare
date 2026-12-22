/** Trusted client address handling. Raw addresses never leave this module. */

type CanonicalIp =
	| { kind: "ipv4"; key: string; address: string }
	/** `prefixKey` is the address's /48, which one host or site may hold whole. */
	| { kind: "ipv6"; key: string; prefixKey: string; address: string };

function parseIpv4(value: string): number[] | null {
	const parts = value.split(".");
	if (parts.length !== 4) return null;
	const octets = parts.map((part) => {
		if (!/^\d{1,3}$/.test(part)) return -1;
		const number = Number(part);
		return number <= 255 ? number : -1;
	});
	return octets.some((part) => part < 0) ? null : octets;
}

function ipv4String(octets: number[]): string {
	return octets.join(".");
}

function ipv4MappedFromWords(words: number[]): number[] | null {
	if (words.length !== 8 || words[0] !== 0 || words[1] !== 0 || words[2] !== 0 || words[3] !== 0 || words[4] !== 0 || words[5] !== 0xffff) return null;
	return [words[6] >>> 8, words[6] & 0xff, words[7] >>> 8, words[7] & 0xff];
}

/** Parse an RFC 5952 IPv6 address into eight 16-bit words. */
function parseIpv6(value: string): number[] | null {
	if (!value || value.includes("%")) return null;
	// A dotted tail is legal IPv6 syntax. Convert it into two hexadecimal words.
	let source = value;
	const lastColon = source.lastIndexOf(":");
	if (source.includes(".") && lastColon >= 0) {
		const octets = parseIpv4(source.slice(lastColon + 1));
		if (!octets) return null;
		source = `${source.slice(0, lastColon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
	}
	const halves = source.split("::");
	if (halves.length > 2) return null;
	const parseHalf = (half: string): number[] | null => {
		if (half === "") return [];
		const pieces = half.split(":");
		const result: number[] = [];
		for (const piece of pieces) {
			if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
			result.push(Number.parseInt(piece, 16));
		}
		return result;
	};
	const left = parseHalf(halves[0]);
	if (!left) return null;
	const right = halves.length === 2 ? parseHalf(halves[1]) : [];
	if (!right) return null;
	if (halves.length === 1) return left.length === 8 ? left : null;
	const gap = 8 - left.length - right.length;
	if (gap < 1) return null;
	return [...left, ...new Array(gap).fill(0), ...right];
}

function wordsToIpv6(words: number[]): string {
	let bestStart = -1;
	let bestLength = 0;
	for (let index = 0; index < 8;) {
		if (words[index] !== 0) {
			index += 1;
			continue;
		}
		const start = index;
		while (index < 8 && words[index] === 0) index += 1;
		if (index - start > bestLength) {
			bestStart = start;
			bestLength = index - start;
		}
	}
	if (bestLength < 2) bestStart = -1;
	const parts: string[] = [];
	for (let index = 0; index < 8;) {
		if (index === bestStart) {
			// The empty component on both sides is what gives a leading or
			// trailing compressed run its required second colon.
			parts.push("");
			index += bestLength;
			if (index === 8) parts.push("");
			continue;
		}
		parts.push(words[index].toString(16));
		index += 1;
	}
	const result = parts.join(":");
	if (result === "") return "::";
	if (result.startsWith(":") && !result.startsWith("::")) return `:${result}`;
	if (result.endsWith(":") && !result.endsWith("::")) return `${result}:`;
	return result;
}

export function canonicalizeIp(value: string): CanonicalIp | null {
	const trimmed = value.trim();
	const ipv4 = parseIpv4(trimmed);
	if (ipv4) {
		const address = ipv4String(ipv4);
		return { kind: "ipv4", key: `v4:${address}`, address };
	}
	const words = parseIpv6(trimmed);
	if (!words) return null;
	const mapped = ipv4MappedFromWords(words);
	if (mapped) {
		const address = ipv4String(mapped);
		return { kind: "ipv4", key: `v4:${address}`, address };
	}
	// A /56 key: the size ISPs most often delegate to a home or site, so one
	// subscriber is one principal however many /64s it routes, and a /48
	// holds 256 of them rather than 65,536. It deliberately discards the
	// subnet and interface identifier. A carrier that gives each device its
	// own /64 may put several subscribers in one /56; they then share limits,
	// as NAT users do. Keep the full canonical address only for internal
	// tests; it is never logged or persisted.
	const prefix = wordsToIpv6([...words.slice(0, 3), words[3] & 0xff00, 0, 0, 0, 0]);
	const site = wordsToIpv6(words.slice(0, 3).concat([0, 0, 0, 0, 0]));
	return { kind: "ipv6", key: `v6:${prefix}/56`, prefixKey: `v6:${site}/48`, address: wordsToIpv6(words) };
}

function isPseudoIpv4(value: string): boolean {
	const parsed = parseIpv4(value);
	return parsed !== null && parsed[0] >= 240;
}

/**
 * The address Cloudflare puts in `CF-Connecting-IP` for a subrequest from a
 * Worker in another zone, whoever the Worker's visitor was. It is shared by
 * every Worker on Cloudflare, so it never identifies a client by itself.
 */
const WORKER_CLIENT_ADDRESS = "2a06:98c0:3600::103";

/** A zone name as Cloudflare writes it in `CF-Worker` (`example.com`, `<account>.workers.dev`). */
const ZONE_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** A Cloudflare Worker in another zone (workerClient), keyed by its zone. */
export type WorkerClient = { kind: "worker"; key: string };

/**
 * Cloudflare's canonical client address headers, with Pseudo IPv4 handling,
 * or for a Cloudflare Worker in another zone, its zone (workerClient). `host`
 * is the hostname the request reached.
 */
export function extractClientIp(headers: Headers, host: string): CanonicalIp | WorkerClient | null {
	if (headers.has("CF-Worker")) return workerClient(headers, host);
	const connectingIpv6 = headers.get("CF-Connecting-IPv6");
	const connectingIp = headers.get("CF-Connecting-IP");
	const parsedV4Header = connectingIp ? canonicalizeIp(connectingIp) : null;
	const pseudoV4 = !!connectingIp && isPseudoIpv4(connectingIp);
	// The shared Worker address without a zone identifies no one.
	if (parsedV4Header && !pseudoV4) return parsedV4Header.address === WORKER_CLIENT_ADDRESS ? null : parsedV4Header;
	if (connectingIpv6) {
		const parsed = canonicalizeIp(connectingIpv6);
		// Only Pseudo IPv4 establishes this header as the original address.
		if (parsed?.kind === "ipv6" && pseudoV4) return parsed.address === WORKER_CLIENT_ADDRESS ? null : parsed;
	}
	return null;
}

/**
 * A Cloudflare Worker in another zone, such as a bot hosted on Workers, has
 * no visitor address: Cloudflare gives all of them the one in
 * WORKER_CLIENT_ADDRESS. So it is keyed by the zone that owns it, which
 * Cloudflare writes in `CF-Worker` and the Worker cannot change (an
 * `<account>.workers.dev` zone is one account's), and is otherwise treated
 * as any client: one zone, one principal, as one address is.
 *
 * Only the shared address, which a direct client cannot present, makes
 * `CF-Worker` trusted (or, in local development, where Wrangler gives a
 * Worker's subrequest the header, a loopback address). In the server's own zone a Worker chooses
 * `CF-Connecting-IP`, the shared address included, so a zone that `host` is
 * in is refused.
 */
function workerClient(headers: Headers, host: string): WorkerClient | null {
	const zone = headers.get("CF-Worker")!.trim().toLowerCase();
	if (!ZONE_PATTERN.test(zone)) return null;
	const server = host.toLowerCase();
	if (server === zone || server.endsWith(`.${zone}`)) return null;
	const connectingIp = headers.get("CF-Connecting-IP");
	// With Pseudo IPv4, the IPv6 address is in its own header.
	const address = connectingIp && isPseudoIpv4(connectingIp) ? headers.get("CF-Connecting-IPv6") : connectingIp;
	const from = address === null ? undefined : canonicalizeIp(address)?.address;
	// In local development (wrangler dev) a Worker's subrequest comes from a loopback address, which no client of a deployment has.
	if (from !== WORKER_CLIENT_ADDRESS && from !== "::1" && !from?.startsWith("127.")) return null;
	return { kind: "worker", key: `worker:${zone}` };
}

function bytesToBase64Url(bytes: ArrayBuffer): string {
	let binary = "";
	for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Compact, deterministic rate-limit key. This unkeyed hash is not anonymization. */
export async function hashIpKey(canonical: CanonicalIp | WorkerClient): Promise<string> {
	return hashKey(canonical.key);
}

/** The rate-limit key of a native IPv6 address's /48, hashed like `hashIpKey`; none for IPv4. */
export async function hashIpv6PrefixKey(canonical: CanonicalIp | WorkerClient): Promise<string | null> {
	return canonical.kind === "ipv6" ? hashKey(canonical.prefixKey) : null;
}

async function hashKey(key: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
	return bytesToBase64Url(digest.slice(0, 16));
}

/** Remove all client-supplied forwarding metadata before the DO sees it. */
export function stripForwardingHeaders(headers: Headers): Headers {
	const clean = new Headers(headers);
	for (const name of [
		"cf-connecting-ip",
		"cf-connecting-ipv6",
		"cf-worker",
		"x-apron-trusted-ip-key",
		"x-apron-trusted-prefix-key",
		"x-apron-client-ip-key",
		"x-forwarded-for",
		"x-forwarded-host",
		"x-forwarded-proto",
		"x-real-ip",
	]) clean.delete(name);
	return clean;
}
