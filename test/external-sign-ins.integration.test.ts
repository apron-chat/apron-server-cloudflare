import { env, runInDurableObject } from 'cloudflare:test';
import { encodeFunctionResult, getChainContractAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import { afterEach, expect, it, vi } from 'vitest';
import { UPLOAD_POLICY } from '../src/budget';
import { fetchEntry } from '../src/index';
import { objectMetrics } from './helpers/metrics';
import { connect as open, exchange, greeting, request, until, type Peer } from './helpers/socket';

// `/oauth/authorize`'s other sign-ins (AUTH_SIWE, AUTH_BLUESKY), on the
// host the sign-in pages serve (https://localhost, as in
// test/sign-in-pages.integration.test.ts). Requests to other hosts (an
// Ethereum RPC endpoint, a Bluesky account's servers) go to a stand-in.
const ORIGIN = 'https://localhost';
const APP = 'com.example.myapp';
const APP_REDIRECT = `${APP}:/signed-in`;

let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const ip = () => `198.51.100.${nextIp++}`;
const connect = () => open({ ip: ip(), origin: null, host: 'localhost' });

type Switches = { siweSignIn?: boolean; blueskySignIn?: boolean; ethRpcUrl?: string; walletConnectProjectId?: string; passkeys?: boolean; passkeyPage?: boolean };
type Outbound = (url: string, init?: RequestInit) => Promise<Response>;

/** Turns `/oauth/authorize`'s sign-ins on in the object, with `outbound` for its requests to other hosts. */
async function configure(switches: Switches, outbound?: Outbound): Promise<void> {
	await runInDurableObject(stub(), (instance) => {
		const server = instance as unknown as { config: Record<string, unknown>; outboundFetch: Outbound };
		const { ethRpcUrl: _, walletConnectProjectId: __, ...rest } = server.config;
		server.config = { ...rest, externalSignIn: true, siweSignIn: false, blueskySignIn: false, ...switches };
		if (outbound) server.outboundFetch = outbound;
	});
}

afterEach(() => runInDurableObject(stub(), (instance) => {
	const server = instance as unknown as { config: Record<string, unknown>; outboundFetch: Outbound };
	const { ethRpcUrl: _, walletConnectProjectId: __, ...rest } = server.config;
	server.config = { ...rest, externalSignIn: false, siweSignIn: false, blueskySignIn: false, passkeys: true, passkeyPage: true };
	server.outboundFetch = (url, init) => fetch(url, init);
}));

/** The Worker's environment with the switches on, for what it answers from its own configuration. */
const withSwitches = () => ({ ...env, AUTH_EXTERNAL: 'true', AUTH_SIWE: 'true', AUTH_BLUESKY: 'true' }) as unknown as Env;

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

/** A client's side of an authorization request (protocol §4.12.2). */
async function client() {
	const verifier = b64(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = b64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
	const state = b64(crypto.getRandomValues(new Uint8Array(12)));
	const params = { response_type: 'code', client_id: APP, redirect_uri: APP_REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state, resource: ORIGIN };
	return {
		state,
		/** The page's query: `external.url`'s own, with the client's parameters added. */
		query(base = `${ORIGIN}/oauth/authorize`) {
			const url = new URL(base);
			for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
			return url.searchParams.toString();
		},
		redeem(code: string, extra: Record<string, unknown> = {}) {
			return { scheme: 'external', code, code_verifier: verifier, redirect_uri: APP_REDIRECT, client_id: APP, ...extra };
		},
		/** The code the page sent back to the client's redirect. */
		code(redirect: string) {
			expect(redirect.startsWith(`${APP_REDIRECT}?`)).toBe(true);
			const url = new URL(redirect);
			expect(url.searchParams.get('state')).toBe(state);
			expect(url.searchParams.get('iss')).toBe(ORIGIN);
			return url.searchParams.get('code')!;
		},
	};
}
type Client = Awaited<ReturnType<typeof client>>;

const page = (path: string) => fetchEntry(new Request(`${ORIGIN}${path}`, { headers: { 'CF-Connecting-IP': ip() } }), withSwitches());
const pagePost = async (path: string, body: unknown) => {
	const response = await fetchEntry(new Request(`${ORIGIN}${path}`, {
		method: 'POST', body: JSON.stringify(body), headers: { 'CF-Connecting-IP': ip(), 'Content-Type': 'application/json', Origin: ORIGIN },
	}), withSwitches());
	return { status: response.status, body: await response.json() as Record<string, any> };
};
/** The page's configuration, as its script reads it. */
const pageConfig = (html: string) => JSON.parse(/<script type="application\/json" id="config">(.*?)<\/script>/s.exec(html)![1]!.replaceAll('\\u003c', '<'));

/** An Ethereum account with a key (an EOA), which signs as `personal_sign` does. */
function wallet() {
	const account = privateKeyToAccount(generatePrivateKey());
	return {
		address: account.address.toLowerCase(),
		sign: (message: string) => account.signMessage({ message }),
	};
}
type Wallet = ReturnType<typeof wallet>;

/** What the page's script does for Ethereum: begin with the wallet's address and chain, sign the message, finish. */
async function signInWithEthereum(app: Client, account: Wallet, query = app.query()) {
	const begun = await pagePost('/oauth/ethereum/begin', { query, address: account.address, chain_id: '0x1' });
	expect(begun.status).toBe(200);
	return { message: begun.body.message as string, ...await pagePost('/oauth/ethereum/finish', { challenge_id: begun.body.challenge_id, signature: await account.sign(begun.body.message) }) };
}

/** Redeems `code` on a new connection, as a client does after the page. */
async function redeemOnNewConnection(app: Client, code: string, extra: Record<string, unknown> = {}): Promise<{ peer: Peer; result: any; error: any }> {
	const peer = await connect();
	await greeting(peer);
	const frame = await request(peer, 'redeem', 'auth', app.redeem(code, extra));
	return { peer, result: frame.result, error: frame.error };
}

it('signs in with Ethereum: a new account named on the page, then the same account again', async () => {
	await configure({ siweSignIn: true });
	const app = await client();
	const html = await (await page(`/oauth/authorize?${app.query()}`)).text();
	expect(html).toContain('<button type="button" data-ethereum>');
	expect(html).toContain('Continue with Ethereum</button>');
	expect(html).not.toContain('<button type="button" data-bluesky>');
	// Without AUTH_BLUESKY, no client metadata either.
	expect((await fetchEntry(new Request(`${ORIGIN}/oauth-client-metadata.json`, { headers: { 'CF-Connecting-IP': ip() } }), { ...withSwitches(), AUTH_BLUESKY: 'false' } as unknown as Env)).status).toBe(404);

	const account = wallet();
	const first = await signInWithEthereum(app, account);
	// The EIP-4361 message, for this host and origin, with the checksummed address.
	const lines = first.message.split('\n');
	expect(lines[0]).toBe('localhost wants you to sign in with your Ethereum account:');
	expect(lines[1]!.toLowerCase()).toBe(account.address);
	expect(lines[1]).not.toBe(account.address);
	expect(lines.slice(2, 4)).toEqual(['', 'Sign in to Apron Demo.']);
	expect(lines).toContain(`URI: ${ORIGIN}`);
	expect(lines).toContain('Chain ID: 1');
	expect(lines.find((line) => line.startsWith('Nonce: '))).toMatch(/^Nonce: [0-9a-f]{24}$/);
	// No account has this address: the page asks the new account's name, with none to suggest without AUTH_SIWE_ETH_RPC_URL.
	expect(first.status).toBe(200);
	expect(first.body.create).toMatchObject({ kind: 'ethereum', name: '' });
	expect(first.body.create.from).toBeUndefined();

	// The name is cleaned as every display name is: one that shows nothing is none.
	for (const name of [' ', '\u3164\u200b']) expect((await pagePost('/oauth/create', { ticket: first.body.create.ticket, name })).body.error).toBe('Enter a display name.');
	const created = await pagePost('/oauth/create', { ticket: first.body.create.ticket, name: 'Sa\u200btos\u202ehi\u3000' });
	expect(created.status).toBe(200);
	// The ticket is used up.
	expect((await pagePost('/oauth/create', { ticket: first.body.create.ticket, name: 'Satoshi' })).body.error).toBe('This sign-in expired. Start again from the app.');
	// The name chosen on the page stays, whatever name the client asks for.
	const signedUp = await redeemOnNewConnection(app, app.code(created.body.redirect), { name: 'Somebody else' });
	try {
		expect(signedUp.result.you.name).toBe('Satoshi');
		expect(signedUp.result.token).toMatch(/^apron_session_/);
		// `/logins` lists the address, the account's only sign-in, which can't be removed.
		const today = new Date().toISOString().slice(0, 10);
		const { skipped } = await exchange(signedUp.peer, 'list', 'command', { room_id: 'general', body: { text: '/logins' } });
		const notice = skipped.find((frame) => frame.method === 'message' && frame.params.from.user_id === '~private')!;
		expect(notice.params.body.text).toBe(`Your sign-ins:\n1. Ethereum account \`${first.message.split('\n')[1]}\`, added ${today}, last used ${today}`);
		expect((await request(signedUp.peer, 'remove', 'command', { room_id: 'general', body: { text: '/logins remove 1' } })).error).toMatchObject({ code: -32001, message: "Your only way to sign in can't be removed. Add another first" });
	} finally { signedUp.peer.close(); }

	// The same address signs in to the same account, straight back to the client.
	const again = await client();
	const second = await signInWithEthereum(again, account);
	expect(second.body).toEqual({ redirect: expect.any(String) });
	const signedIn = await redeemOnNewConnection(again, again.code(second.body.redirect));
	try {
		expect(signedIn.result.you).toMatchObject({ user_id: signedUp.result.you.user_id, name: 'Satoshi' });
	} finally { signedIn.peer.close(); }
});

it('offers the browser\'s wallets, and with a WalletConnect project ID a wallet on another device, with the CSP each needs', async () => {
	const project = '0123456789abcdef0123456789abcdef';
	const inline = (html: string) => [...html.matchAll(/<script nonce="[^"]+">(.*?)<\/script>/gs)].map((match) => match[1]!);
	const app = await client();

	await configure({ siweSignIn: true });
	let response = await page(`/oauth/authorize?${app.query()}`);
	let html = await response.text();
	let csp = response.headers.get('Content-Security-Policy')!;
	// The icons wallets announce themselves with (EIP-6963), and no host but the page's own.
	expect(csp).toContain('img-src data:;');
	expect(csp).toContain("connect-src 'self';");
	expect(csp).not.toContain('walletconnect');
	expect(html).toContain('<div id="wallets" class="screen" hidden>');
	// Said under the button, where the script finds no wallet.
	expect(html).toContain('<p class="muted" data-ethereum-none hidden>');
	expect(html).not.toContain('id="walletconnect"');
	expect(html).not.toContain('<button type="button" data-walletconnect>');
	expect(pageConfig(html).walletConnect).toBeUndefined();
	// Nor its part of the script, which alone would load /oauth/wallet-connect.js.
	expect(html).not.toContain('wallet-connect.js');
	expect(html).not.toContain('function walletConnect');
	for (const script of inline(html)) expect(() => new Function(script)).not.toThrow();

	await configure({ siweSignIn: true, walletConnectProjectId: project });
	response = await page(`/oauth/authorize?${app.query()}`);
	html = await response.text();
	csp = response.headers.get('Content-Security-Policy')!;
	// The relay and Verify's frame; the WalletConnect script is the page's own, loaded with its nonce.
	expect(csp).toContain("connect-src 'self' wss://relay.walletconnect.org https://verify.walletconnect.org;");
	expect(csp).toContain('frame-src https://verify.walletconnect.org;');
	expect(csp).toMatch(/script-src 'nonce-[^' ]+';/);
	expect(html).toContain('<div id="walletconnect" class="screen" hidden>');
	expect(html).toContain('<button type="button" data-walletconnect>');
	expect(html).toContain('"/oauth/wallet-connect.js"');
	expect(pageConfig(html).walletConnect).toEqual({ projectId: project, name: 'Apron Demo' });
	for (const script of inline(html)) expect(() => new Function(script)).not.toThrow();

	// Without Ethereum, none of it.
	await configure({ blueskySignIn: true, walletConnectProjectId: project });
	response = await page(`/oauth/authorize?${app.query()}`);
	html = await response.text();
	csp = response.headers.get('Content-Security-Policy')!;
	expect(csp).not.toContain('img-src');
	expect(csp).not.toContain('walletconnect');
	expect(html).not.toContain('id="wallets"');
	expect(pageConfig(html).walletConnect).toBeUndefined();
});

it('refuses a signature from another key, and a message signed twice', async () => {
	await configure({ siweSignIn: true });
	const app = await client();
	const begun = await pagePost('/oauth/ethereum/begin', { query: app.query(), address: wallet().address, chain_id: '0x1' });
	const forged = await pagePost('/oauth/ethereum/finish', { challenge_id: begun.body.challenge_id, signature: await wallet().sign(begun.body.message) });
	expect(forged).toEqual({ status: 400, body: { error: "That signature isn't from the address the wallet shared. Try again." } });

	const account = wallet();
	const fresh = await pagePost('/oauth/ethereum/begin', { query: app.query(), address: account.address, chain_id: 10 });
	expect(fresh.body.message).toContain('Chain ID: 10');
	const signature = await account.sign(fresh.body.message);
	expect((await pagePost('/oauth/ethereum/finish', { challenge_id: fresh.body.challenge_id, signature })).status).toBe(200);
	expect((await pagePost('/oauth/ethereum/finish', { challenge_id: fresh.body.challenge_id, signature })).body).toEqual({ error: 'This sign-in expired. Try again.' });

	// A page request for another server, or without an address, goes no further.
	expect((await pagePost('/oauth/ethereum/begin', { query: app.query().replace('resource=', 'resource=x'), address: account.address, chain_id: '0x1' })).status).toBe(400);
	expect((await pagePost('/oauth/ethereum/begin', { query: app.query(), chain_id: '0x1' })).body.error).toBe("The wallet didn't share an address. Try again.");
});

/** ENS's Universal Resolver's reverse lookup, as viem asks it of mainnet. */
const REVERSE_ABI = [{
	name: 'reverseWithGateways', type: 'function', stateMutability: 'view',
	inputs: [{ type: 'bytes', name: 'reverseName' }, { type: 'uint256', name: 'coinType' }, { type: 'string[]', name: 'gateways' }],
	outputs: [{ type: 'string', name: 'resolvedName' }, { type: 'address', name: 'resolver' }, { type: 'address', name: 'reverseResolver' }],
}] as const;
const UNIVERSAL_RESOLVER = getChainContractAddress({ chain: mainnet, contract: 'ensUniversalResolver' }).toLowerCase();

/** A JSON-RPC endpoint at https://rpc.example.com/v1 that answers `eth_call` with `answer`, by its target (`to`, absent for a deployless call). */
function rpcEndpoint(answer: (to: string | undefined, data: string) => Response | Hex) {
	const calls: Array<string | undefined> = [];
	const outbound = async (url: string, init?: RequestInit) => {
		expect(url).toBe('https://rpc.example.com/v1');
		expect(init?.redirect).toBe('manual');
		const { method, params: [{ to, data }] } = JSON.parse(String(init!.body));
		expect(method).toBe('eth_call');
		calls.push(to?.toLowerCase());
		const result = answer(to?.toLowerCase(), data);
		return result instanceof Response ? result : Response.json({ jsonrpc: '2.0', id: 1, result });
	};
	return { calls, outbound };
}

it("suggests the address's ENS name for a new account, where AUTH_SIWE_ETH_RPC_URL finds one, as ENS's Universal Resolver checks it", async () => {
	const account = wallet();
	let name = 'satoshi.eth';
	const resolver = `0x${'ab'.repeat(20)}` as Hex;
	const rpc = rpcEndpoint((to) => {
		expect(to).toBe(UNIVERSAL_RESOLVER);
		if (name === 'mismatch') return Response.json({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted', data: '0xef9c03ce' } });
		return encodeFunctionResult({ abi: REVERSE_ABI, functionName: 'reverseWithGateways', result: [name, resolver, resolver] });
	});
	await configure({ siweSignIn: true, ethRpcUrl: 'https://rpc.example.com/v1' }, rpc.outbound);
	const app = await client();
	const named = await signInWithEthereum(app, account);
	// The name is the new account's user_id too, as it is.
	expect(named.body.create).toMatchObject({ name: 'satoshi.eth', userId: 'satoshi.eth' });
	// A key's signature takes no request: the one call is the name's.
	expect(rpc.calls).toEqual([UNIVERSAL_RESOLVER]);
	// Whatever display name is chosen on the page.
	const created = await pagePost('/oauth/create', { ticket: named.body.create.ticket, name: 'Satoshi N' });
	const signedUp = await redeemOnNewConnection(app, app.code(created.body.redirect));
	signedUp.peer.close();
	expect(signedUp.result.you).toMatchObject({ user_id: 'satoshi.eth', name: 'Satoshi N' });
	// Another address with the same name, once its own owner's: the ID is taken, so it takes one from the name chosen.
	const second = await client();
	const taken = await signInWithEthereum(second, wallet());
	expect(taken.body.create).toMatchObject({ name: 'satoshi.eth' });
	expect(taken.body.create.userId).toBeUndefined();
	const other = await redeemOnNewConnection(second, second.code((await pagePost('/oauth/create', { ticket: taken.body.create.ticket, name: 'Sato' })).body.redirect));
	other.peer.close();
	expect(other.result.you.user_id).toMatch(/^sato_\d{4}$/);

	// A name the resolver won't vouch for, or one that isn't normalized as people should see it, isn't offered.
	for (const unsuitable of ['mismatch', 'Satoshi.eth', '']) {
		name = unsuitable;
		const other = await signInWithEthereum(await client(), wallet());
		expect(other.body.create).toMatchObject({ name: '' });
		expect(other.body.create.from).toBeUndefined();
	}
});

it('signs in a smart account on chain 1, which the chain vouches for (ERC-6492), and never on another chain', async () => {
	// No key signs for this address: only the chain can say the signature is its.
	const address = `0x${'5a'.repeat(20)}`;
	const signature = `0x${'11'.repeat(97)}`;
	let valid = true;
	const rpc = rpcEndpoint((to) => {
		expect(to).toBeUndefined();
		return `0x${valid ? '1'.padStart(64, '0') : '0'.repeat(64)}`;
	});
	await configure({ siweSignIn: true, ethRpcUrl: 'https://rpc.example.com/v1' }, rpc.outbound);
	const begin = async (chain: string) => {
		const app = await client();
		const begun = await pagePost('/oauth/ethereum/begin', { query: app.query(), address, chain_id: chain });
		return pagePost('/oauth/ethereum/finish', { challenge_id: begun.body.challenge_id, signature });
	};
	expect((await begin('0x1')).body.create).toMatchObject({ kind: 'ethereum' });
	valid = false;
	expect((await begin('0x1')).body.error).toBe("That signature isn't from the address the wallet shared. Try again.");
	valid = true;
	const calls = rpc.calls.length;
	expect((await begin('0xa')).body.error).toBe("That signature isn't from the address the wallet shared. Try again.");
	expect(rpc.calls.length).toBe(calls);
});

it("never takes the chain's word for an address linked by its key, so the RPC endpoint can't sign in to it; a smart account's, linked by the chain, still signs in", async () => {
	// An endpoint that vouches for any signature, as a compromised one could; ENS has no names.
	const rpc = rpcEndpoint((to) => to === undefined ? `0x${'1'.padStart(64, '0')}` : Response.json({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted', data: '0xef9c03ce' } }));
	await configure({ siweSignIn: true, ethRpcUrl: 'https://rpc.example.com/v1' }, rpc.outbound);
	const signUp = async (app: Client, made: { body: Record<string, any> }, name: string) => {
		const created = await pagePost('/oauth/create', { ticket: made.body.create.ticket, name });
		const { peer, result } = await redeemOnNewConnection(app, app.code(created.body.redirect));
		peer.close();
		return result.you.user_id as string;
	};
	const finish = async (app: Client, address: string, sign: (message: string) => Promise<string>) => {
		const begun = await pagePost('/oauth/ethereum/begin', { query: app.query(), address, chain_id: '0x1' });
		return pagePost('/oauth/ethereum/finish', { challenge_id: begun.body.challenge_id, signature: await sign(begun.body.message) });
	};

	// Linked by its key: another key's signature, which the endpoint vouches for, is refused before any code.
	const owner = wallet();
	const ownerApp = await client();
	const userId = await signUp(ownerApp, await signInWithEthereum(ownerApp, owner), 'Ada');
	const forger = wallet();
	const calls = rpc.calls.length;
	expect(await finish(await client(), owner.address, forger.sign)).toEqual({ status: 400, body: { error: 'This address signs in here with its own key. Sign the message with the wallet that holds it.' } });
	expect(rpc.calls.length).toBe(calls + 1);
	// Its own key still signs in.
	const again = await client();
	const back = await signInWithEthereum(again, owner);
	const signedIn = await redeemOnNewConnection(again, again.code(back.body.redirect));
	signedIn.peer.close();
	expect(signedIn.result.you.user_id).toBe(userId);

	// A smart account, which only the chain vouches for, signs in by the chain's word each time.
	const smart = `0x${'5a'.repeat(20)}`;
	const contractSignature = async () => `0x${'11'.repeat(97)}`;
	const smartApp = await client();
	const smartId = await signUp(smartApp, await finish(smartApp, smart, contractSignature), 'Safe');
	const later = await client();
	const smartBack = await finish(later, smart, contractSignature);
	const smartIn = await redeemOnNewConnection(later, later.code(smartBack.body.redirect));
	smartIn.peer.close();
	expect(smartIn.result.you.user_id).toBe(smartId);
});

it('adds an Ethereum account to a signed-in account, and never another account\'s', async () => {
	await configure({ siweSignIn: true });
	const metrics = await objectMetrics();
	// An account made with one address.
	const first = wallet();
	const app = await client();
	const made = await signInWithEthereum(app, first);
	const created = await pagePost('/oauth/create', { ticket: made.body.create.ticket, name: 'Ada' });
	const { peer, result } = await redeemOnNewConnection(app, app.code(created.body.redirect));
	const taken = wallet();
	const otherApp = await client();
	const otherMade = await signInWithEthereum(otherApp, taken);
	await pagePost('/oauth/create', { ticket: otherMade.body.create.ticket, name: 'Eve' }).then(async (done) => (await redeemOnNewConnection(otherApp, otherApp.code(done.body.redirect))).peer.close());
	try {
		// Signed in, a begin's page adds a sign-in to this account.
		const begun = await request(peer, 'begin', 'auth', { scheme: 'external' });
		const url = new URL(begun.result.external.url);
		expect(url.searchParams.get('request')).toMatch(/^rq_[A-Za-z0-9_-]{43}$/);
		const adding = await client();
		const query = adding.query(url.href);
		const html = await (await page(`/oauth/authorize?${query}`)).text();
		expect(html).toContain('<h1>Add a sign-in</h1>');
		expect(html).toContain(`Ada (@${result.you.user_id})`);

		// Another account's address is refused on the page.
		const refused = await signInWithEthereum(adding, taken, query);
		expect(refused.body.error).toBe('This Ethereum account already signs in to another account here. Sign in to that account instead, or use another.');

		// A new address is added: its code works only on this account's connection.
		const second = wallet();
		const added = await signInWithEthereum(adding, second, query);
		const code = adding.code(added.body.redirect);
		const elsewhere = await redeemOnNewConnection(adding, code);
		elsewhere.peer.close();
		expect(elsewhere.error).toMatchObject({ code: -32001, message: "That sign-in is for another account's connection" });
		expect((await request(peer, 'add', 'auth', adding.redeem(code))).result).toEqual({ you: expect.objectContaining({ user_id: result.you.user_id }) });

		// Now either address signs in to the account.
		const later = await client();
		const back = await signInWithEthereum(later, second);
		const signedIn = await redeemOnNewConnection(later, later.code(back.body.redirect));
		signedIn.peer.close();
		expect(signedIn.result.you.user_id).toBe(result.you.user_id);
		// Each is counted (the `sign_in` metric) by its method, after both new accounts; the refused ones are not.
		expect(metrics.of('sign_in').map((point) => point.blobs.slice(1))).toEqual(['new', 'new', 'add', 'login'].map((outcome) => ['ethereum', outcome]));

		// `/logins` lists both, and the first can go now that the second signs in.
		const { skipped } = await exchange(peer, 'list', 'command', { room_id: 'general', body: { text: '/logins list' } });
		const listed = skipped.find((frame) => frame.method === 'message' && frame.params.from.user_id === '~private')!.params.body.text as string;
		expect(listed).toMatch(new RegExp(`^Your sign-ins:\\n1\\. Ethereum account \`${first.address}\`, .*\\n2\\. Ethereum account \`${second.address}\`, `, 'i'));
		expect((await request(peer, 'remove', 'command', { room_id: 'general', body: { text: '/logins remove 1' } })).result).toEqual({});
		const gone = await client();
		expect((await signInWithEthereum(gone, first)).body.create).toBeDefined();
	} finally { peer.close(); }
});

it('signs in with Bluesky through the account\'s own sign-in server, suggesting its handle for a new account', async () => {
	const metrics = await objectMetrics();
	const did = 'did:plc:abcdefghijklmnopqrstuvwx';
	const pushed: { form?: URLSearchParams; proofs: string[] } = { proofs: [] };
	let redeemed: URLSearchParams | undefined;
	const jwt = (token: string) => JSON.parse(atob(token.split('.')[1]!.replaceAll('-', '+').replaceAll('_', '/')));
	await configure({ blueskySignIn: true }, async (url, init) => {
		const target = new URL(url);
		expect(init?.redirect).toBe('manual');
		if (target.host === 'cloudflare-dns.com') {
			expect(target.searchParams.get('name')).toBe('_atproto.alice.bsky.social');
			return Response.json({ Answer: [{ data: `"did=${did}"` }] });
		}
		if (url === `https://plc.directory/${did}`) {
			return Response.json({ id: did, alsoKnownAs: ['at://alice.bsky.social'], service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.com' }] });
		}
		if (url === 'https://pds.example.com/.well-known/oauth-protected-resource') return Response.json({ authorization_servers: ['https://auth.example.com'] });
		if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
			return Response.json({
				issuer: 'https://auth.example.com', authorization_endpoint: 'https://auth.example.com/oauth/authorize', token_endpoint: 'https://auth.example.com/oauth/token',
				pushed_authorization_request_endpoint: 'https://auth.example.com/oauth/par', dpop_signing_alg_values_supported: ['ES256'],
			});
		}
		const proof = new Headers(init?.headers).get('DPoP')!;
		if (url === 'https://auth.example.com/oauth/par') {
			pushed.proofs.push(proof);
			// The first request is asked for a nonce, as AT Protocol servers do.
			if (!jwt(proof).nonce) return Response.json({ error: 'use_dpop_nonce' }, { status: 400, headers: { 'DPoP-Nonce': 'n1' } });
			pushed.form = new URLSearchParams(String(init!.body));
			return Response.json({ request_uri: 'urn:ietf:params:oauth:request_uri:req-1', expires_in: 60 }, { status: 201, headers: { 'DPoP-Nonce': 'n2' } });
		}
		if (url === 'https://auth.example.com/oauth/token') {
			expect(jwt(proof)).toMatchObject({ htm: 'POST', htu: 'https://auth.example.com/oauth/token', nonce: 'n2' });
			redeemed = new URLSearchParams(String(init!.body));
			return Response.json({ access_token: 'at', token_type: 'DPoP', sub: did, scope: 'atproto' });
		}
		throw new Error(`unexpected request to ${url}`);
	});
	const served = await page('/oauth-client-metadata.json');
	// At the conventional path, which Bluesky's page names by the host alone; the old path is gone.
	expect(served.headers.get('Access-Control-Allow-Origin')).toBe('*');
	expect((await page('/oauth/bluesky/client-metadata.json')).status).toBe(404);
	const metadataAt = (method: string) => fetchEntry(new Request(`${ORIGIN}/oauth-client-metadata.json`, { method, headers: { 'CF-Connecting-IP': ip() } }), withSwitches());
	expect((await metadataAt('HEAD')).status).toBe(200);
	expect((await metadataAt('POST')).status).toBe(405);
	const metadata = await served.json();
	expect(metadata).toMatchObject({
		client_id: `${ORIGIN}/oauth-client-metadata.json`, redirect_uris: [`${ORIGIN}/oauth/bluesky/callback`], scope: 'atproto',
		token_endpoint_auth_method: 'none', dpop_bound_access_tokens: true, application_type: 'web',
	});

	const app = await client();
	expect(await (await page(`/oauth/authorize?${app.query()}`)).text()).toContain('<input id="bluesky-handle"');
	expect((await pagePost('/oauth/bluesky/begin', { query: app.query(), handle: 'not a handle' })).body.error).toBe("That isn't a handle. Enter one such as alice.bsky.social.");
	const begun = await pagePost('/oauth/bluesky/begin', { query: app.query(), handle: '@Alice.bsky.social' });
	expect(begun.status).toBe(200);
	expect(begun.body.redirect).toBe('https://auth.example.com/oauth/authorize?client_id=https%3A%2F%2Flocalhost%2Foauth-client-metadata.json&request_uri=urn%3Aietf%3Aparams%3Aoauth%3Arequest_uri%3Areq-1');
	expect(pushed.proofs.map((proof) => jwt(proof).nonce)).toEqual([undefined, 'n1']);
	expect(Object.fromEntries(pushed.form!)).toMatchObject({
		client_id: `${ORIGIN}/oauth-client-metadata.json`, redirect_uri: `${ORIGIN}/oauth/bluesky/callback`, scope: 'atproto',
		response_type: 'code', code_challenge_method: 'S256', login_hint: 'alice.bsky.social',
	});
	const state = pushed.form!.get('state')!;

	// An answer from another server is not taken, and the page opens again saying so.
	const wrong = await page(`/oauth/bluesky/callback?code=c1&state=${state}&iss=https://evil.example.com`);
	expect(pageConfig(await wrong.text()).notice).toBe("That answer didn't come from your account's sign-in server. Try again.");
	// That used the sign-in up: begin again.
	await pagePost('/oauth/bluesky/begin', { query: app.query(), handle: 'alice.bsky.social' });
	const callback = await page(`/oauth/bluesky/callback?code=c1&state=${pushed.form!.get('state')}&iss=https://auth.example.com`);
	expect(callback.status).toBe(200);
	const verifier = redeemed!.get('code_verifier')!;
	expect(b64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))).toBe(pushed.form!.get('code_challenge'));
	expect(redeemed!.get('code')).toBe('c1');
	const create = pageConfig(await callback.text()).create;
	expect(create).toMatchObject({ kind: 'bluesky', name: 'alice.bsky.social', userId: 'alice.bsky.social' });

	const created = await pagePost('/oauth/create', { ticket: create.ticket, name: create.name });
	const signedUp = await redeemOnNewConnection(app, app.code(created.body.redirect));
	signedUp.peer.close();
	expect(signedUp.result.you).toMatchObject({ user_id: 'alice.bsky.social', name: 'alice.bsky.social' });

	// Again: straight back to the client, signed in to the same account.
	const again = await client();
	await pagePost('/oauth/bluesky/begin', { query: again.query(), handle: 'alice.bsky.social' });
	const back = await page(`/oauth/bluesky/callback?code=c2&state=${pushed.form!.get('state')}&iss=https://auth.example.com`);
	expect(back.status).toBe(303);
	const signedIn = await redeemOnNewConnection(again, again.code(back.headers.get('Location')!));
	signedIn.peer.close();
	expect(signedIn.result.you.user_id).toBe(signedUp.result.you.user_id);
	expect(metrics.of('sign_in').map((point) => point.blobs.slice(1))).toEqual([['bluesky', 'new'], ['bluesky', 'login']]);
});

/** A PNG header of the given size: all the sniffer reads. */
function png(bytes = 64): Uint8Array<ArrayBuffer> {
	const data = new Uint8Array(bytes);
	data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
	return data;
}

/** A JPEG's start, 1×1 (SOI, then a start-of-frame). */
function jpeg(bytes = 64): Uint8Array<ArrayBuffer> {
	const data = new Uint8Array(bytes);
	data.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1, 3]);
	return data;
}

const AVATAR_CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';

/**
 * A Bluesky account's servers for `handle`, past the nonce dance the test
 * above covers, with Ethereum on too; its profile and images from `other`,
 * whose requests are listed in `asked`. `signIn` goes through the page to
 * the callback's answer.
 */
async function blueskyServers(handle: string, did: string, other: (url: string) => Response | undefined) {
	const asked: string[] = [];
	let state = '';
	await configure({ blueskySignIn: true, siweSignIn: true }, async (url, init) => {
		const target = new URL(url);
		if (target.host === 'cloudflare-dns.com') return Response.json({ Answer: [{ data: `"did=${did}"` }] });
		if (url === `https://plc.directory/${did}`) {
			return Response.json({ id: did, alsoKnownAs: [`at://${handle}`], service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.com' }] });
		}
		if (url === 'https://pds.example.com/.well-known/oauth-protected-resource') return Response.json({ authorization_servers: ['https://auth.example.com'] });
		if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
			return Response.json({
				issuer: 'https://auth.example.com', authorization_endpoint: 'https://auth.example.com/oauth/authorize', token_endpoint: 'https://auth.example.com/oauth/token',
				pushed_authorization_request_endpoint: 'https://auth.example.com/oauth/par', dpop_signing_alg_values_supported: ['ES256'],
			});
		}
		if (url === 'https://auth.example.com/oauth/par') {
			state = new URLSearchParams(String(init!.body)).get('state')!;
			return Response.json({ request_uri: 'urn:ietf:params:oauth:request_uri:req-1' }, { status: 201 });
		}
		if (url === 'https://auth.example.com/oauth/token') return Response.json({ access_token: 'at', token_type: 'DPoP', sub: did, scope: 'atproto' });
		expect(init?.redirect).toBe('manual');
		asked.push(url);
		const answer = other(url);
		if (answer) return answer;
		throw new Error(`unexpected request to ${url}`);
	});
	const signIn = async (query: string) => {
		await pagePost('/oauth/bluesky/begin', { query, handle });
		return await page(`/oauth/bluesky/callback?code=c1&state=${state}&iss=https://auth.example.com`);
	};
	return { asked, signIn };
}

/** A sign-up as `handle` (blueskyServers), under the name the page suggests. */
async function blueskySignUp(handle: string, did: string, other: (url: string) => Response | undefined) {
	const { asked, signIn } = await blueskyServers(handle, did, other);
	const app = await client();
	const create = pageConfig(await (await signIn(app.query())).text()).create;
	const created = await pagePost('/oauth/create', { ticket: create.ticket, name: create.name });
	return { asked, create, ...await redeemOnNewConnection(app, app.code(created.body.redirect)) };
}

const profileUrl = (did: string) => `https://pds.example.com/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(did)}&collection=app.bsky.actor.profile&rkey=self`;
const profile = (did: string, avatar: Record<string, unknown>) => Response.json({ uri: `at://${did}/app.bsky.actor.profile/self`, value: { $type: 'app.bsky.actor.profile', displayName: 'Bob', avatar } });
const avatarOf = (userId: string) => runInDurableObject(stub(), (instance) => (instance as unknown as { store: { accounts: { get(id: string): { avatar?: string } | null } } }).store.accounts.get(userId)?.avatar);

it('gives a new Bluesky account its profile picture as its avatar, from its PDS where it fits', async () => {
	const did = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
	const image = png(2_048);
	const { peer, result, asked, create } = await blueskySignUp('bob.bsky.social', did, (url) => {
		if (url === profileUrl(did)) return profile(did, { $type: 'blob', ref: { $link: AVATAR_CID }, mimeType: 'image/png', size: image.byteLength });
		if (url === `https://pds.example.com/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${AVATAR_CID}`) return new Response(image, { headers: { 'Content-Type': 'image/png' } });
		return undefined;
	});
	try {
		// The page suggests the profile's display name, and the username is still the handle.
		expect(create).toMatchObject({ name: 'Bob', userId: 'bob.bsky.social' });
		expect(result.you).toMatchObject({ user_id: 'bob.bsky.social', name: 'Bob' });
		// The connection that made the account hears of it.
		const { frame } = await until(peer, (frame) => frame.method === 'user' && !!frame.params?.you?.avatar);
		const avatar: string = frame.params.you.avatar;
		expect(avatar).toMatch(/^https:\/\/media\.test\/a\/[A-Za-z0-9_-]+$/);
		expect(await avatarOf('bob.bsky.social')).toBe(avatar);
		const object = await env.MEDIA!.get(new URL(avatar).pathname.slice(1));
		expect(object!.httpMetadata!.contentType).toBe('image/png');
		expect(new Uint8Array(await object!.arrayBuffer())).toEqual(image);
		// The profile once for the name, once for the avatar.
		expect(asked).toEqual([profileUrl(did), profileUrl(did), `https://pds.example.com/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${AVATAR_CID}`]);
	} finally { peer.close(); }
});

it('takes a smaller copy from Bluesky\'s CDN when the original is past the avatar size, and none when no copy fits', async () => {
	const max = UPLOAD_POLICY!.maxAvatarBytes;
	const did = 'did:plc:cccccccccccccccccccccccc';
	const thumbnail = jpeg(1_024);
	const { peer, asked } = await blueskySignUp('carol.bsky.social', did, (url) => {
		if (url === profileUrl(did)) return profile(did, { $type: 'blob', ref: { $link: AVATAR_CID }, mimeType: 'image/png', size: max + 1 });
		if (url === `https://cdn.bsky.app/img/avatar/plain/${did}/${AVATAR_CID}@jpeg`) return new Response(jpeg(max + 1), { headers: { 'Content-Type': 'image/jpeg' } });
		if (url === `https://cdn.bsky.app/img/avatar_thumbnail/plain/${did}/${AVATAR_CID}@jpeg`) return new Response(thumbnail, { headers: { 'Content-Type': 'image/jpeg' } });
		return undefined;
	});
	try {
		const { frame } = await until(peer, (frame) => frame.method === 'user' && !!frame.params?.you?.avatar);
		const object = await env.MEDIA!.get(new URL(frame.params.you.avatar).pathname.slice(1));
		expect(object!.httpMetadata!.contentType).toBe('image/jpeg');
		expect(new Uint8Array(await object!.arrayBuffer())).toEqual(thumbnail);
		// The original is never read: the record says it is too large.
		expect(asked).toEqual([profileUrl(did), profileUrl(did), `https://cdn.bsky.app/img/avatar/plain/${did}/${AVATAR_CID}@jpeg`, `https://cdn.bsky.app/img/avatar_thumbnail/plain/${did}/${AVATAR_CID}@jpeg`]);
	} finally { peer.close(); }

	// Neither copy fits, or is an image: no avatar.
	const other = 'did:plc:dddddddddddddddddddddddd';
	const none = await blueskySignUp('dave.bsky.social', other, (url) => {
		if (url === profileUrl(other)) return profile(other, { $type: 'blob', ref: { $link: AVATAR_CID }, mimeType: 'image/png', size: max + 1 });
		if (url.includes('/avatar/plain/')) return new Response(jpeg(max + 1));
		if (url.includes('/avatar_thumbnail/plain/')) return new Response('<html>not an image</html>');
		return undefined;
	});
	none.peer.close();
	await vi.waitFor(() => expect(none.asked).toHaveLength(4));
	expect(await avatarOf('dave.bsky.social')).toBeUndefined();
});

it('leaves a new Bluesky account without an avatar when its profile has none', async () => {
	const did = 'did:plc:eeeeeeeeeeeeeeeeeeeeeeee';
	const noProfile = await blueskySignUp('erin.bsky.social', did, (url) => url === profileUrl(did) ? Response.json({ error: 'RecordNotFound' }, { status: 400 }) : undefined);
	noProfile.peer.close();
	// Named by the handle, with no display name to suggest.
	expect(noProfile.create.name).toBe('erin.bsky.social');
	await vi.waitFor(() => expect(noProfile.asked).toEqual([profileUrl(did), profileUrl(did)]));
	expect(await avatarOf('erin.bsky.social')).toBeUndefined();
	const other = 'did:plc:ffffffffffffffffffffffff';
	// A display name that cleans to nothing, or past the name limits, is none: the handle it is.
	const noAvatar = await blueskySignUp('fay.bsky.social', other, (url) => url === profileUrl(other) ? Response.json({ value: { displayName: ' \u200b' } }) : undefined);
	noAvatar.peer.close();
	expect(noAvatar.create.name).toBe('fay.bsky.social');
	await vi.waitFor(() => expect(noAvatar.asked).toEqual([profileUrl(other), profileUrl(other)]));
	expect(await avatarOf('fay.bsky.social')).toBeUndefined();
	const third = 'did:plc:gggggggggggggggggggggggg';
	const long = await blueskySignUp('gus.bsky.social', third, (url) => url === profileUrl(third) ? Response.json({ value: { displayName: 'G'.repeat(500) } }) : undefined);
	long.peer.close();
	expect(long.create.name).toBe('gus.bsky.social');
});

it('reads no profile picture with uploads turned off, and leaves none pending when a limit is reached', async () => {
	const toggle = (on: boolean | undefined) => runInDurableObject(stub(), (instance) => (instance as unknown as { store: { server: { setToggle(feature: string, on: boolean | undefined): void } } }).store.server.setToggle('uploads', on));
	const did = 'did:plc:jjjjjjjjjjjjjjjjjjjjjjjj';
	await toggle(false);
	try {
		const off = await blueskySignUp('jo.bsky.social', did, (url) => url === profileUrl(did) ? Response.json({ value: {} }) : undefined);
		off.peer.close();
		// The display name only: no avatar is looked for.
		expect(off.asked).toEqual([profileUrl(did)]);
		expect(await avatarOf('jo.bsky.social')).toBeUndefined();
	} finally { await toggle(undefined); }

	// At the storage cap, the image is fetched but no upload is left behind.
	const other = 'did:plc:kkkkkkkkkkkkkkkkkkkkkkkk';
	const image = png(256);
	const uploadRows = () => runInDurableObject(stub(), (instance) => (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM uploads WHERE owner_id = 'kim.bsky.social'").one().n as number);
	const setStored = (bytes: string | null) => runInDurableObject(stub(), (instance) => {
		const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
		const before = sql.exec("SELECT value FROM _meta WHERE key = 'upload_bytes'").toArray()[0]?.value as string | undefined;
		if (bytes === null) sql.exec("DELETE FROM _meta WHERE key = 'upload_bytes'");
		else sql.exec("INSERT OR REPLACE INTO _meta (key, value) VALUES ('upload_bytes', ?)", bytes);
		return before ?? null;
	});
	const before = await setStored(String(UPLOAD_POLICY!.storedBytesCap));
	try {
		const full = await blueskySignUp('kim.bsky.social', other, (url) => {
			if (url === profileUrl(other)) return profile(other, { $type: 'blob', ref: { $link: AVATAR_CID }, mimeType: 'image/png', size: image.byteLength });
			if (url.startsWith('https://pds.example.com/xrpc/com.atproto.sync.getBlob?')) return new Response(image);
			return undefined;
		});
		full.peer.close();
		await vi.waitFor(() => expect(full.asked).toHaveLength(3));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(await avatarOf('kim.bsky.social')).toBeUndefined();
		expect(await uploadRows()).toBe(0);
	} finally { await setStored(before); }
});

it('gives an account without an avatar the profile picture of a Bluesky account it adds, and leaves one it has', async () => {
	const did = 'did:plc:hhhhhhhhhhhhhhhhhhhhhhhh';
	const image = png(512);
	const { asked, signIn } = await blueskyServers('hal.bsky.social', did, (url) => {
		if (url === profileUrl(did)) return profile(did, { $type: 'blob', ref: { $link: AVATAR_CID }, mimeType: 'image/png', size: image.byteLength });
		if (url.startsWith('https://pds.example.com/xrpc/com.atproto.sync.getBlob?')) return new Response(image);
		return undefined;
	});
	const app = await client();
	const made = await signInWithEthereum(app, wallet());
	const created = await pagePost('/oauth/create', { ticket: made.body.create.ticket, name: 'Hal' });
	const { peer, result } = await redeemOnNewConnection(app, app.code(created.body.redirect));
	try {
		const addBluesky = async (through = signIn) => {
			const begun = await request(peer, 'begin', 'auth', { scheme: 'external' });
			const adding = await client();
			const back = await through(adding.query(begun.result.external.url));
			expect(back.status).toBe(303);
			return await request(peer, 'add', 'auth', adding.redeem(adding.code(back.headers.get('Location')!)));
		};
		expect((await addBluesky()).result.you.user_id).toBe(result.you.user_id);
		const { frame } = await until(peer, (frame) => frame.method === 'user' && !!frame.params?.you?.avatar);
		expect(await avatarOf(result.you.user_id)).toBe(frame.params.you.avatar);
		// No display name is read for an addition: the account keeps its own.
		expect(asked).toEqual([profileUrl(did), `https://pds.example.com/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${AVATAR_CID}`]);
		expect(frame.params.you.name).toBe('Hal');

		// Another Bluesky account added now reads nothing: the account has an avatar.
		const other = await blueskyServers('hal2.bsky.social', 'did:plc:iiiiiiiiiiiiiiiiiiiiiiii', () => undefined);
		expect((await addBluesky(other.signIn)).result.you.avatar).toBe(frame.params.you.avatar);
		expect(other.asked).toEqual([]);
	} finally { peer.close(); }
});

it('counts an Ethereum sign-in at the token endpoint as one', async () => {
	await configure({ siweSignIn: true });
	const metrics = await objectMetrics();
	const owner = wallet();
	const buy = async (app: Awaited<ReturnType<typeof client>>, redirect: string) => (await fetchEntry(new Request(`${ORIGIN}/oauth/token`, {
		method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', ...app.redeem(app.code(redirect)) }).toString(),
		headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': ip() },
	}), withSwitches())).status;
	const app = await client();
	const made = await signInWithEthereum(app, owner);
	expect(await buy(app, (await pagePost('/oauth/create', { ticket: made.body.create.ticket, name: 'Ada' })).body.redirect)).toBe(200);
	const again = await client();
	expect(await buy(again, (await signInWithEthereum(again, owner)).body.redirect)).toBe(200);
	expect(metrics.of('sign_in').map((point) => point.blobs.slice(1))).toEqual([['ethereum', 'new'], ['ethereum', 'login']]);
});

it('refuses an addition\'s code at the token endpoint', async () => {
	await configure({ siweSignIn: true });
	const app = await client();
	const made = await signInWithEthereum(app, wallet());
	const created = await pagePost('/oauth/create', { ticket: made.body.create.ticket, name: 'Ada' });
	const { peer } = await redeemOnNewConnection(app, app.code(created.body.redirect));
	try {
		const begun = await request(peer, 'begin', 'auth', { scheme: 'external' });
		const adding = await client();
		const added = await signInWithEthereum(adding, wallet(), adding.query(begun.result.external.url));
		const form = { grant_type: 'authorization_code', code: adding.code(added.body.redirect), code_verifier: 'x'.repeat(43), redirect_uri: APP_REDIRECT, client_id: APP };
		const response = await fetchEntry(new Request(`${ORIGIN}/oauth/token`, {
			method: 'POST', body: new URLSearchParams(form).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': ip() },
		}), withSwitches());
		expect(await response.json()).toEqual({ error: 'invalid_grant' });
	} finally { peer.close(); }
});

it('signs in with Bluesky on http://localhost too, as a loopback client whose callback comes back through 127.0.0.1', async () => {
	await configure({ blueskySignIn: true }, async () => new Response('not found', { status: 404 }));
	const app = await client();
	const local = (path: string) => fetchEntry(new Request(`http://localhost:8787${path}`, { headers: { 'CF-Connecting-IP': ip() } }), withSwitches());
	expect(await (await local(`/oauth/authorize?${app.query().replaceAll(encodeURIComponent(ORIGIN), encodeURIComponent('http://localhost:8787'))}`)).text()).toContain('<input id="bluesky-handle"');
	const back = await fetchEntry(new Request('http://127.0.0.1:8787/oauth/bluesky/callback?code=c1&state=s1&iss=https%3A%2F%2Fauth.example.com', { headers: { 'CF-Connecting-IP': ip() } }), withSwitches());
	expect(back.status).toBe(303);
	expect(back.headers.get('Location')).toBe('http://localhost:8787/oauth/bluesky/callback?code=c1&state=s1&iss=https%3A%2F%2Fauth.example.com');
	// Only the callback, and only with Bluesky on.
	expect((await fetchEntry(new Request('http://127.0.0.1:8787/oauth/authorize', { headers: { 'CF-Connecting-IP': ip() } }), withSwitches())).status).not.toBe(303);
	expect((await fetchEntry(new Request('http://127.0.0.1:8787/oauth/bluesky/callback?state=s1', { headers: { 'CF-Connecting-IP': ip() } }), { ...withSwitches(), AUTH_BLUESKY: 'false' } as unknown as Env)).status).not.toBe(303);
});

it('lists its ways (ext:auth_external), and opens the page on the one a begin prefers', async () => {
	await configure({ siweSignIn: true, blueskySignIn: true });
	const peer = await connect();
	try {
		const { server } = await greeting(peer);
		expect(server.params.capabilities).toContain('ext:auth_external');
		expect(server.params.ext.auth_external).toEqual({ options: [{ id: 'passkey', label: 'Passkey' }, { id: 'ethereum', label: 'Ethereum' }, { id: 'bluesky', label: 'Bluesky' }] });
		const begin = async (ext?: unknown) => new URL((await request(peer, 'begin', 'auth', { scheme: 'external', ...(ext ? { ext } : {}) })).result.external.url);
		expect((await begin({ auth_external: { prefer: 'ethereum' } })).search).toBe('?provider=ethereum');
		expect((await begin({ auth_external: { prefer: 'bluesky' } })).searchParams.get('provider')).toBe('bluesky');
		// An unknown way, or none, opens the page that lists them all.
		for (const ext of [{ auth_external: { prefer: 'github' } }, { auth_external: { prefer: 7 } }, { auth_external: 'ethereum' }, undefined]) expect((await begin(ext)).search).toBe('');
	} finally { peer.close(); }

	// The page leads with the chosen way, and keeps the others, the passkey's included, a click away.
	const app = await client();
	const ethereum = await (await page(`/oauth/authorize?${app.query(`${ORIGIN}/oauth/authorize?provider=ethereum`)}`)).text();
	expect(ethereum).toContain('<div class="actions"><button type="button" class="primary" data-ethereum>');
	expect(ethereum).toContain('<button type="button" class="link" data-other>Other ways to sign in</button>');
	expect(ethereum).toMatch(/<div data-others hidden><div class="or">or<\/div>\n<div class="ways">\n<button type="button" data-passkey>Continue with passkey<\/button>\n<button type="button" data-bluesky>/);
	const bluesky = await (await page(`/oauth/authorize?${app.query(`${ORIGIN}/oauth/authorize?provider=bluesky`)}`)).text();
	expect(bluesky).toContain('<div id="bluesky-field" class="field"><label for="bluesky-handle">');
	const passkey = await (await page(`/oauth/authorize?${app.query(`${ORIGIN}/oauth/authorize?provider=passkey`)}`)).text();
	expect(passkey).toContain('<button type="button" class="primary" data-passkey>Continue with passkey</button><button type="button" data-cancel>Cancel</button></div><p class="muted switch">New here?');
	expect(passkey).toContain('data-other>Other ways to sign in');
	// An unknown one is the usual page.
	const plain = await (await page(`/oauth/authorize?${app.query()}`)).text();
	expect(await (await page(`/oauth/authorize?${app.query(`${ORIGIN}/oauth/authorize?provider=github`)}`)).text()).not.toContain('data-other>');
	expect(plain).not.toContain('data-other>');

	// With only passkeys, there is one way: no extension.
	await configure({});
	const single = await connect();
	try {
		const { server } = await greeting(single);
		expect(server.params.capabilities).not.toContain('ext:auth_external');
		expect(server.params.ext.auth_external).toBeUndefined();
	} finally { single.close(); }
});

it('without passkeys (AUTH_PASSKEY off), signs in only with the page\'s other ways, named by the one there is', async () => {
	await configure({ passkeys: false, passkeyPage: false, blueskySignIn: true });
	const peer = await connect();
	try {
		const { server } = await greeting(peer);
		expect(server.params.auth).toEqual(['token', 'external', 'guest']);
		expect(server.params.signup).toEqual(['token', 'external']);
		// One way: no list of ways, but its name as external sign-in's label (§3.2).
		expect(server.params.capabilities).not.toContain('ext:auth_external');
		expect(server.params.labels).toEqual({ external: 'Bluesky' });
		expect((await request(peer, 'pk', 'auth', { scheme: 'webauthn', action: 'login', step: 'begin' })).error).toMatchObject({ code: -32601 });
	} finally { peer.close(); }

	const noPasskeys = { ...env, AUTH_PASSKEY: 'false', AUTH_EXTERNAL: 'true', AUTH_BLUESKY: 'true' } as unknown as Env;
	const get = (path: string) => fetchEntry(new Request(`${ORIGIN}${path}`, { headers: { 'CF-Connecting-IP': ip() } }), noPasskeys);
	// The passkey page and its ceremony are gone; `/oauth/authorize` stays, with no passkey on it.
	expect((await get('/passkey?action=login')).status).toBe(404);
	expect((await fetchEntry(new Request(`${ORIGIN}/passkey/begin`, { method: 'POST', body: '{}', headers: { 'CF-Connecting-IP': ip(), Origin: ORIGIN } }), noPasskeys)).status).toBe(404);
	const app = await client();
	const html = await (await get(`/oauth/authorize?${app.query()}`)).text();
	expect(html).not.toMatch(/<button[^>]*data-passkey/);
	expect(html).not.toContain('data-screen="register"');
	expect(html).not.toContain('<div id="register"');
	expect(html).toContain('<div class="ways">\n<button type="button" data-bluesky>');
	expect(html).toContain('<div class="actions"><button type="button" data-cancel>Cancel</button></div>');
});
