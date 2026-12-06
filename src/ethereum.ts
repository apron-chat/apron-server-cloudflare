/*
 * Sign-In with Ethereum (EIP-4361) for the `/oauth/authorize` page: the
 * message the server asks a wallet to sign, the address that signed it
 * (`personal_sign`, EIP-191), and, with an Ethereum JSON-RPC endpoint
 * (ETH_RPC_URL), a contract wallet's signature (EIP-1271) and the address's
 * ENS name, which the page offers as a new account's name. Pure helpers and
 * bounded requests only: what is kept, and when, is the Durable Object's
 * (index.ts, "Sign-in pages").
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

/** How long the page has to get the message signed, from its begin: a wallet may ask to unlock first. */
export const SIWE_TTL_MS = 10 * 60_000;
/** An address as the page sends it: `0x` and 40 hex digits, any case. */
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
/** A signature as `personal_sign` returns it: r, s and v, 65 bytes; contract wallets' may be longer. */
const SIGNATURE_PATTERN = /^0x(?:[0-9a-fA-F]{2}){65,2048}$/;
/** Longest ENS name offered as a display name; longer ones are left out. */
const MAX_ENS_NAME_CHARS = 255;
/** How long one JSON-RPC call may take. */
const RPC_TIMEOUT_MS = 5_000;
/** The most of an RPC answer read: ENS names and booleans are small. */
const MAX_RPC_RESPONSE_BYTES = 64 * 1024;

/** The ENS registry, the same address on mainnet and its testnets. */
const ENS_REGISTRY = "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e";
/** Function selectors: `resolver(bytes32)`, `name(bytes32)`, `addr(bytes32)`, `isValidSignature(bytes32,bytes)`. */
const SELECTOR = { resolver: "0178b8bf", name: "691f3431", addr: "3b3b57de", isValidSignature: "1626ba7e" } as const;
/** EIP-1271's answer for a valid signature: the selector of `isValidSignature`. */
const EIP1271_MAGIC = "0x1626ba7e";

export interface SiweFields {
	/** The server's host, as RFC 3986 authority: what the wallet checks against the page's origin. */
	domain: string;
	/** The signing address, EIP-55 checksummed. */
	address: string;
	statement: string;
	/** The server's origin. */
	uri: string;
	chainId: number;
	nonce: string;
	issuedAt: string;
	expirationTime: string;
}

/** The EIP-4361 message for `fields`, exactly as the wallet shows and signs it. */
export function siweMessage(fields: SiweFields): string {
	return [
		`${fields.domain} wants you to sign in with your Ethereum account:`,
		fields.address,
		"",
		fields.statement,
		"",
		`URI: ${fields.uri}`,
		"Version: 1",
		`Chain ID: ${fields.chainId}`,
		`Nonce: ${fields.nonce}`,
		`Issued At: ${fields.issuedAt}`,
		`Expiration Time: ${fields.expirationTime}`,
	].join("\n");
}

/** `value` as a lowercase address, or undefined. */
export function parseAddress(value: unknown): string | undefined {
	return typeof value === "string" && ADDRESS_PATTERN.test(value) ? value.toLowerCase() : undefined;
}

/** A chain ID as a wallet's `eth_chainId` gives it (`0x1`), or a number: a positive safe integer, or undefined. */
export function parseChainId(value: unknown): number | undefined {
	const parsed = typeof value === "number" ? value : typeof value === "string" && /^0x[0-9a-fA-F]{1,13}$/.test(value) ? Number.parseInt(value, 16) : NaN;
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** An address in EIP-55 mixed case. */
export function checksumAddress(address: string): string {
	const lower = address.toLowerCase().replace(/^0x/, "");
	const hash = toHex(keccak_256(new TextEncoder().encode(lower)));
	let out = "0x";
	for (let index = 0; index < lower.length; index++) out += Number.parseInt(hash[index]!, 16) >= 8 ? lower[index]!.toUpperCase() : lower[index]!;
	return out;
}

/** An address as people read it: `0x1234…abcd`. */
export function shortAddress(address: string): string {
	const checksummed = checksumAddress(address);
	return `${checksummed.slice(0, 6)}…${checksummed.slice(-4)}`;
}

/** The EIP-191 hash that `personal_sign` signs for `message`. */
export function personalMessageHash(message: string): Uint8Array {
	const body = new TextEncoder().encode(message);
	const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${body.length}`);
	const joined = new Uint8Array(prefix.length + body.length);
	joined.set(prefix);
	joined.set(body, prefix.length);
	return keccak_256(joined);
}

/**
 * The lowercase address whose key made `signature` (65 bytes: r, s, and v as
 * 27 or 28, or 0 or 1) over `hash`, or undefined for any other signature.
 */
export function recoverAddress(hash: Uint8Array, signature: string): string | undefined {
	if (!SIGNATURE_PATTERN.test(signature) || signature.length !== 2 + 130) return undefined;
	const bytes = fromHex(signature.slice(2));
	const v = bytes[64]!;
	const recovery = v >= 27 ? v - 27 : v;
	if (recovery !== 0 && recovery !== 1) return undefined;
	const recovered = new Uint8Array(65);
	recovered[0] = recovery;
	recovered.set(bytes.subarray(0, 64), 1);
	try {
		const publicKey = secp256k1.recoverPublicKey(recovered, hash, { prehash: false });
		const point = secp256k1.Point.fromBytes(publicKey).toBytes(false);
		return `0x${toHex(keccak_256(point.subarray(1)).subarray(12))}`;
	} catch {
		return undefined;
	}
}

/** Whether `signature` is a well-formed hex signature, as a contract wallet's may be. */
export function wellFormedSignature(signature: unknown): signature is string {
	return typeof signature === "string" && SIGNATURE_PATTERN.test(signature);
}

/** An Ethereum JSON-RPC call: `eth_call` against the latest block. */
export type EthCall = (to: string, data: string) => Promise<string | undefined>;

/**
 * `eth_call` through the JSON-RPC endpoint `rpcUrl` (ETH_RPC_URL), bounded in
 * time and size, with no redirects: the hex it returns, or undefined for any
 * failure, which callers treat as no answer.
 */
export function rpcEthCall(rpcUrl: string, fetcher: typeof fetch = fetch): EthCall {
	return async (to, data) => {
		const deadline = new AbortController();
		const timer = setTimeout(() => deadline.abort(), RPC_TIMEOUT_MS);
		try {
			const response = await fetcher(rpcUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
				redirect: "manual",
				signal: deadline.signal,
			});
			if (!response.ok) return undefined;
			const text = await boundedText(response, MAX_RPC_RESPONSE_BYTES);
			const answer = text === undefined ? undefined : JSON.parse(text) as { result?: unknown };
			return typeof answer?.result === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(answer.result) ? answer.result.toLowerCase() : undefined;
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
		}
	};
}

/**
 * Whether the contract at `address` accepts `signature` over `hash`
 * (EIP-1271), as a contract wallet signs: only on the chain `call` reaches.
 */
export async function contractSignatureValid(call: EthCall, address: string, hash: Uint8Array, signature: string): Promise<boolean> {
	const sig = fromHex(signature.slice(2));
	const data = `0x${SELECTOR.isValidSignature}${toHex(hash)}${word(64n)}${word(BigInt(sig.length))}${toHex(sig)}${"00".repeat((32 - sig.length % 32) % 32)}`;
	const result = await call(address, data);
	return result !== undefined && result.length >= 10 && result.slice(0, 10) === EIP1271_MAGIC;
}

/**
 * The primary ENS name of `address` (its reverse record, `<addr>.addr.reverse`),
 * if that name resolves back to the address, as ENS asks clients to check;
 * else undefined. Only names an on-chain resolver answers: an off-chain one
 * (CCIP-Read) gives none here.
 */
export async function ensName(call: EthCall, address: string): Promise<string | undefined> {
	const lower = address.toLowerCase().replace(/^0x/, "");
	const reverseNode = namehash(`${lower}.addr.reverse`);
	const reverseResolver = await resolverOf(call, reverseNode);
	if (!reverseResolver) return undefined;
	const name = decodeString(await call(reverseResolver, `0x${SELECTOR.name}${toHex(reverseNode)}`));
	if (!name || name.length > MAX_ENS_NAME_CHARS || !/^[^\s/\\]+\.[^\s/\\]+$/u.test(name)) return undefined;
	const node = namehash(name);
	const resolver = await resolverOf(call, node);
	if (!resolver) return undefined;
	const forward = decodeAddress(await call(resolver, `0x${SELECTOR.addr}${toHex(node)}`));
	return forward === `0x${lower}` ? name : undefined;
}

async function resolverOf(call: EthCall, node: Uint8Array): Promise<string | undefined> {
	const resolver = decodeAddress(await call(ENS_REGISTRY, `0x${SELECTOR.resolver}${toHex(node)}`));
	return resolver && resolver !== `0x${"0".repeat(40)}` ? resolver : undefined;
}

/** ENS's namehash (ENSIP-1) of a name, already normalized as resolvers store it. */
export function namehash(name: string): Uint8Array {
	let node: Uint8Array = new Uint8Array(32);
	if (!name) return node;
	for (const label of name.split(".").reverse()) {
		const joined = new Uint8Array(64);
		joined.set(node);
		joined.set(keccak_256(new TextEncoder().encode(label)), 32);
		node = keccak_256(joined);
	}
	return node;
}

/** An ABI-encoded `address` return, or undefined. */
function decodeAddress(result: string | undefined): string | undefined {
	if (!result || result.length !== 2 + 64) return undefined;
	return `0x${result.slice(2 + 24)}`;
}

/** An ABI-encoded `string` return, or undefined. */
function decodeString(result: string | undefined): string | undefined {
	if (!result || result.length < 2 + 128) return undefined;
	const bytes = fromHex(result.slice(2));
	const offset = Number(readWord(bytes, 0));
	if (!Number.isSafeInteger(offset) || offset + 32 > bytes.length) return undefined;
	const length = Number(readWord(bytes, offset));
	if (!Number.isSafeInteger(length) || offset + 32 + length > bytes.length) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(offset + 32, offset + 32 + length)) || undefined;
	} catch {
		return undefined;
	}
}

function readWord(bytes: Uint8Array, at: number): bigint {
	return BigInt(`0x${toHex(bytes.subarray(at, at + 32)) || "0"}`);
}

function word(value: bigint): string {
	return value.toString(16).padStart(64, "0");
}

export function toHex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out;
}

function fromHex(hex: string): Uint8Array {
	const out = new Uint8Array(hex.length / 2);
	for (let index = 0; index < out.length; index++) out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
	return out;
}

/** A response's body as text, or undefined past `limit` bytes. */
export async function boundedText(response: Response, limit: number): Promise<string | undefined> {
	if (Number(response.headers.get("Content-Length") ?? 0) > limit) return undefined;
	const reader = response.body?.getReader();
	if (!reader) return "";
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
	return new TextDecoder().decode(joined);
}
