/*
 * Sign-In with Ethereum (EIP-4361) for the `/oauth/authorize` page, with
 * viem: the message the server asks a wallet to sign (`createSiweMessage`),
 * and whether the address signed it (`validateSiweMessage`, `verifyHash`):
 * a key's signature (`personal_sign`, EIP-191) is checked here, and, with an
 * Ethereum mainnet JSON-RPC endpoint (AUTH_SIWE_ETH_RPC_URL), a smart account's on
 * chain 1, deployed (EIP-1271) or not yet (ERC-6492). With the endpoint, the
 * address's primary ENS name (ENS's Universal Resolver, which checks that the
 * name resolves back to the address, offchain names included) is what the
 * page offers as a new account's name. viem's requests go through
 * `ethereumClient`, bounded as every request to another host is
 * (outbound.ts). Pure helpers and bounded requests only: what is kept, and
 * when, is the Durable Object's (index.ts, "Sign-in pages").
 */
import { createClient, custom, getAddress, hashMessage, isAddress, isAddressEqual, recoverAddress, type Client, type CustomTransport, type Hex } from "viem";
import { getEnsName, verifyHash } from "viem/actions";
import { mainnet } from "viem/chains";
import { normalize } from "viem/ens";
import { createSiweMessage, parseSiweMessage, validateSiweMessage } from "viem/siwe";
import type { EthereumSigner } from "./domain";
import { boundedText, publicHttpsUrl, type Fetcher } from "./outbound";

/** How long the page has to get the message signed, from its begin: a wallet may ask to unlock first. */
export const SIWE_TTL_MS = 10 * 60_000;
/** An address as the page sends it: `0x` and 40 hex digits, any case. */
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
/** A signature as `personal_sign` returns it: r, s and v, 65 bytes; a smart account's may be longer. */
const SIGNATURE_PATTERN = /^0x(?:[0-9a-fA-F]{2}){65,4096}$/;
/** Longest ENS name offered as a display name; longer ones are left out. */
const MAX_ENS_NAME_CHARS = 255;
/** How long one request to the RPC endpoint or an ENS gateway may take. */
const REQUEST_TIMEOUT_MS = 5_000;
/** The most of an answer read: RPC results and gateway answers here are small. */
const MAX_RESPONSE_BYTES = 64 * 1024;
/** An ENS lookup's gateway requests (CCIP-Read) for one sign-in, and the URLs of each lookup tried. */
const MAX_GATEWAY_REQUESTS = 8;
const MAX_GATEWAY_URLS = 3;
/** How long a new account's ENS name is looked for, in all. */
const ENS_NAME_DEADLINE_MS = 10_000;

/** A viem client for Ethereum mainnet (`ethereumClient`). */
export type EthereumClient = Client<CustomTransport, typeof mainnet>;

export interface SiweFields {
	/** The server's host, as RFC 3986 authority: what the wallet checks against the page's origin. */
	domain: string;
	/** The signing address, any case. */
	address: string;
	statement: string;
	/** The server's origin. */
	uri: string;
	chainId: number;
	/** At least 8 letters and digits. */
	nonce: string;
	issuedAt: Date;
	expirationTime: Date;
}

/**
 * The statement for signing in to the server titled `title`: "Sign in to
 * <title>." where EIP-4361's grammar allows it (ASCII letters, digits, spaces
 * and RFC 3986's punctuation), with a line break (a title's U+2028, say) as a
 * space; otherwise "Sign in.", since wallets that parse the message strictly,
 * Brave's among them, refuse anything else.
 */
export function siweStatement(title: string): string {
	const statement = `Sign in to ${title.replace(/[\r\n\u2028\u2029]+/g, " ")}.`;
	return /^[A-Za-z0-9 \-._~:/?#[\]@!$&'()*+,;=]*$/.test(statement) ? statement : "Sign in.";
}

/** The EIP-4361 message for `fields`, exactly as the wallet shows and signs it. */
export function siweMessage(fields: SiweFields): string {
	return createSiweMessage({ ...fields, address: getAddress(fields.address), version: "1" });
}

/** `value` as a lowercase address, or undefined. */
export function parseAddress(value: unknown): string | undefined {
	return typeof value === "string" && ADDRESS_PATTERN.test(value) && isAddress(value, { strict: false }) ? value.toLowerCase() : undefined;
}

/** A chain ID as a wallet's `eth_chainId` gives it (`0x1`), or a number: a positive safe integer, or undefined. */
export function parseChainId(value: unknown): number | undefined {
	const parsed = typeof value === "number" ? value : typeof value === "string" && /^0x[0-9a-fA-F]{1,13}$/.test(value) ? Number.parseInt(value, 16) : NaN;
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** An address in EIP-55 mixed case. */
export function checksumAddress(address: string): string {
	return getAddress(address.toLowerCase());
}

/** An address as people read it: `0x1234…abcd`. */
export function shortAddress(address: string): string {
	const checksummed = checksumAddress(address);
	return `${checksummed.slice(0, 6)}…${checksummed.slice(-4)}`;
}

/** Whether `signature` is a well-formed hex signature, as a key's or a smart account's may be. */
export function wellFormedSignature(signature: unknown): signature is Hex {
	return typeof signature === "string" && SIGNATURE_PATTERN.test(signature);
}

/**
 * A viem client for Ethereum mainnet whose JSON-RPC requests go to `rpcUrl`
 * (AUTH_SIWE_ETH_RPC_URL) and whose ENS gateway requests (CCIP-Read, EIP-3668) go to
 * public `https` names only, each through `fetcher` with no redirects,
 * within 5 seconds and 64 KB. Without `rpcUrl`, every request fails, so only
 * what needs none works: a key's signature. A client is made for one
 * sign-in: its gateway requests are `MAX_GATEWAY_REQUESTS` at most, the
 * first `MAX_GATEWAY_URLS` URLs of each lookup, as a name's own resolver
 * chooses the gateways (and how many lookups) and may be anyone's.
 */
export function ethereumClient(rpcUrl: string | undefined, fetcher: Fetcher): EthereumClient {
	let gatewayRequests = 0;
	const transport = custom({
		async request({ method, params }: { method: string; params?: unknown }) {
			if (!rpcUrl) throw new Error("No Ethereum JSON-RPC endpoint is configured");
			const text = await boundedRequest(fetcher, rpcUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? [] }),
			});
			const answer = JSON.parse(text) as { result?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown } };
			if (answer.error) {
				// viem reads a revert's data from the error, as an EIP-1193 provider gives it.
				throw Object.assign(new Error(typeof answer.error.message === "string" ? answer.error.message : "JSON-RPC error"), {
					code: typeof answer.error.code === "number" ? answer.error.code : -32603, data: answer.error.data,
				});
			}
			return answer.result;
		},
	}, { retryCount: 0 });
	// A bare client, with each action imported on its own (`viem/actions`): a public client would bring every action into the bundle.
	return createClient({
		chain: mainnet, transport, batch: { multicall: false },
		ccipRead: {
			async request({ data, sender, urls }) {
				for (const url of urls.slice(0, MAX_GATEWAY_URLS)) {
					const target = publicHttpsUrl(url.replace("{sender}", sender.toLowerCase()).replace("{data}", data));
					if (!target) continue;
					if (++gatewayRequests > MAX_GATEWAY_REQUESTS) throw new Error("Too many ENS gateway requests");
					const get = url.includes("{data}");
					try {
						const text = await boundedRequest(fetcher, target, get ? { method: "GET" } : {
							method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data, sender }),
						});
						const result = (JSON.parse(text) as { data?: unknown }).data;
						if (typeof result === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(result)) return result as Hex;
					} catch { /* the next gateway */ }
				}
				throw new Error("No ENS gateway answered");
			},
		},
	});
}

/**
 * Who vouches that `signature` is `address`'s over `message`, the SIWE
 * message this server made for that address, for `domain` (the server's
 * host) and with `nonce`, before its expiry: `key`, the address's key,
 * checked here with no request; else `contract`, on chain 1 only, a smart
 * account, asked of the chain through `client` (EIP-1271, ERC-6492), whose
 * word is the RPC endpoint's; else undefined. Never another chain's smart
 * accounts, which mainnet can't vouch for. The caller decides whether the
 * chain's word is enough (StoredCredential.signer).
 */
export async function siweSigner(client: EthereumClient, input: { message: string; signature: Hex; address: string; domain: string; nonce: string; chainId: number }): Promise<EthereumSigner | undefined> {
	const address = getAddress(input.address.toLowerCase());
	if (!validateSiweMessage({ message: parseSiweMessage(input.message), address, domain: input.domain, nonce: input.nonce })) return undefined;
	const hash = hashMessage(input.message);
	try {
		if (isAddressEqual(await recoverAddress({ hash, signature: input.signature }), address)) return "key";
	} catch { /* not a key's signature: a smart account's may be any length */ }
	if (input.chainId !== 1) return undefined;
	try {
		return await verifyHash(client, { address, hash, signature: input.signature }) ? "contract" : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The primary ENS name of `address`, which ENS's Universal Resolver returns
 * only where it resolves back to the address, if it is already normalized
 * (ENSIP-15), as a name shown to people should be; else undefined, and
 * undefined after `ENS_NAME_DEADLINE_MS` however far it got: a name is a
 * suggestion, never worth holding a sign-in for.
 */
export async function ensName(client: EthereumClient, address: string, deadlineMs = ENS_NAME_DEADLINE_MS): Promise<string | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), deadlineMs);
	});
	const lookup = (async () => {
		try {
			const name = await getEnsName(client, { address: getAddress(address.toLowerCase()) });
			if (!name || name.length > MAX_ENS_NAME_CHARS || normalize(name) !== name) return undefined;
			return name;
		} catch {
			return undefined;
		}
	})();
	try {
		return await Promise.race([lookup, late]);
	} finally {
		clearTimeout(timer);
	}
}

/** A request to a public `https` URL through `fetcher`, bounded in time and size, with no redirects: its body, or an error. */
async function boundedRequest(fetcher: Fetcher, url: string, init: RequestInit): Promise<string> {
	if (!publicHttpsUrl(url)) throw new Error("Only public https addresses are reached");
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await fetcher(url, { ...init, redirect: "manual", signal: deadline.signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const text = await boundedText(response, MAX_RESPONSE_BYTES);
		if (text === undefined) throw new Error("Answer too large");
		return text;
	} finally {
		clearTimeout(timer);
	}
}

/** Bytes as lowercase hex, without `0x`. */
export function toHex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out;
}
