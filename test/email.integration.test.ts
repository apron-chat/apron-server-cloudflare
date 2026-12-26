import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { loadConfig, type EmailConfig } from '../src/config';
import { objectMetrics } from './helpers/metrics';
import { connect as open, exchange, greeting, request, until, type Frame, type Peer } from './helpers/socket';

// Email sign-in (protocol §4.11) end to end, with a stand-in for the `EMAIL`
// send binding. The tests' deployment has no sender, as most have none, so
// each test turns email on in the object.
const ADMIN_TOKEN = 'admin-token-0123456789abcdef';
const SERVER = 'wss://demo.test/ws';
const EMAIL = { send: async (mail: Mail) => { if (sendFails) throw Object.assign(new Error(`no route to ${mail.to}`), { code: sendFails }); outbox.push(mail); } };
const CONFIG = loadConfig({ ...env, EMAIL, AUTH_EMAIL_FROM: 'login@demo.test', AUTH_EMAIL_SERVER: SERVER } as unknown as Parameters<typeof loadConfig>[0]).email!;
const POLICY = CONFIG.policy;

type Mail = { to: string; from: { email: string; name: string }; subject: string; text: string };
type Runtime = {
	config: { email?: EmailConfig; adminToken?: string; access: string };
	runtimeEnv: Record<string, unknown>;
	store: { accounts: { register(input: Record<string, unknown>): unknown }; credentials: { add(input: Record<string, unknown>): unknown; resetAuth(input: { userId: string }): number } };
	lobbyReady: boolean;
	applyAccess(): void;
	takeEmailProposal(attachment: { tier: string }, token: string, state?: string): Promise<unknown>;
	handleEmailProposal(socket: WebSocket, attachment: Record<string, unknown>, request: Record<string, unknown>): Promise<void>;
	closePolicy(socket: WebSocket, attachment: Record<string, unknown>, code: number, reason: string): void;
	issueSession(userId: string, origin: string | undefined, now: number): Promise<string>;
};

let outbox: Mail[] = [];
let sendFails = '';
let peers: Peer[] = [];
let nextIp = 1;
const stub = () => env.DEMO.getByName('public-demo-v1');
const ip = () => `192.0.2.${nextIp++}`;
const address = () => `ada.${crypto.randomUUID().slice(0, 8)}@example.com`;
const newState = () => `state-${crypto.randomUUID()}`;
const wrongFor = (code: string) => code === '000000' ? '111111' : '000000';

/** Turns email on, with the plan's policy changed by `changes`, or off with null. */
const configure = (changes: Partial<typeof POLICY> | null) => runInDurableObject(stub(), (instance) => {
	const runtime = instance as unknown as Runtime;
	const { email: _, ...rest } = runtime.config;
	runtime.config = { ...rest, adminToken: ADMIN_TOKEN, ...(changes ? { email: { ...CONFIG, policy: { ...POLICY, ...changes } } } : {}) };
	runtime.runtimeEnv = { ...runtime.runtimeEnv, EMAIL };
});

beforeEach(async () => {
	outbox = [];
	// Most tests mail one address more often than a day allows; the limits test does not.
	await configure({ sendsPerAddressDay: 20 });
});
afterEach(async () => {
	sendFails = '';
	for (const peer of peers) peer.close();
	peers = [];
	await configure(null);
});

/** A new connection past its opening frames, closed after the test. */
async function connect(options: { origin?: string | null; at?: string } = {}): Promise<Peer> {
	const peer = await open({ ip: options.at ?? ip(), ...(options.origin !== undefined ? { origin: options.origin } : {}) });
	peers.push(peer);
	await greeting(peer);
	return peer;
}

const auth = (peer: Peer, params: Record<string, unknown>) => request(peer, crypto.randomUUID(), 'auth', params);
/** Presents a code or a link's token (§4.11.3). */
const approve = (peer: Peer, token: string, extra: Record<string, unknown> = {}) => auth(peer, { scheme: 'email', token, ...extra });
const DENIED = -32001;

/** Proposes `email` on `peer` (§4.11.1): the email it sent, with its code and any link's token. */
async function propose(peer: Peer, email: string, extra: Record<string, unknown> = {}) {
	const before = outbox.length;
	expect((await auth(peer, { scheme: 'email', email, ...extra })).result).toEqual({});
	expect(outbox.length).toBe(before + 1);
	const mail = outbox[before]!;
	expect(mail).toMatchObject({ to: email.trim().toLowerCase(), from: { email: 'login@demo.test', name: 'Apron Demo' } });
	const code = /^Your verification code to .+: ([0-9]{6})$/m.exec(mail.text)![1]!;
	const link = /^(https:\S+)$/m.exec(mail.text)?.[1];
	return { ...mail, code, link, token: link ? new URLSearchParams(link.split('#')[1]).get('token')! : '' };
}

/** A connection signed in to `userId`, an account with a passkey, made on first use. */
async function signedIn(userId: string): Promise<Peer> {
	const token = await runInDurableObject(stub(), (instance) => {
		const runtime = instance as unknown as Runtime;
		try {
			runtime.store.accounts.register({
				userId, name: userId, userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
				credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
			});
		} catch { /* made before */ }
		return runtime.issueSession(userId, undefined, Date.now());
	});
	const peer = await connect();
	expect((await auth(peer, { scheme: 'token', token })).result.you.user_id).toBe(userId);
	return peer;
}

/** Runs a command in `general`: its reply, and the text of the `~private` notices before it. */
async function command(peer: Peer, text: string): Promise<{ reply: Frame; notice: string }> {
	const { frame, skipped } = await exchange(peer, crypto.randomUUID(), 'command', { room_id: 'general', body: { text } });
	return { reply: frame, notice: skipped.filter((entry) => entry.params?.from?.user_id === '~private').map((entry) => entry.params.body.text).join('\n') };
}

it('signs up and signs in by code or link on connections not signed in, once, for a session any client resumes', async () => {
	const email = address();
	const proposer = await open({ ip: ip() });
	peers.push(proposer);
	const { server } = await greeting(proposer);
	expect([server.params.auth, server.params.signup]).toEqual([['webauthn', 'email', 'token', 'guest'], ['webauthn', 'email', 'token']]);

	// The reply says nothing of the account; the email says it signs up, and has the code and, for a proposal with `state`, the link.
	const state = newState();
	const before = Date.now();
	const mail = await propose(proposer, `  ${email.toUpperCase()} `, { name: 'Ada', state });
	expect(mail.subject).toBe(`${mail.code} is your Apron Demo verification code`);
	expect(mail.text).toContain('create an account on Apron Demo');
	const fragment = new URLSearchParams(mail.link!.split('#')[1]);
	expect(mail.link!.startsWith('https://link.apron.chat/#')).toBe(true);
	expect([fragment.get('server'), fragment.get('state')]).toEqual([SERVER, state]);
	// The connection may wait for its code as long as the proposal lasts.
	const deadlines = await runInDurableObject(stub(), (_instance, ctx) => ctx.getWebSockets().map((socket) => (socket.deserializeAttachment() as { authDeadline: number }).authDeadline));
	expect(Math.max(...deadlines)).toBeGreaterThanOrEqual(before + POLICY.proposalSeconds * 1_000);

	// A code alone works only where it was asked for (§4.11.2), and a wrong one is not the end of it.
	expect((await approve(await connect(), mail.code)).error.code).toBe(DENIED);
	expect((await approve(proposer, wrongFor(mail.code))).error).toMatchObject({ code: DENIED, message: 'Code is not the one in the email, check it and try again' });
	const signedUp = (await approve(proposer, mail.code)).result;
	expect(signedUp.you.name).toBe('Ada');
	const userId: string = signedUp.you.user_id;
	expect(userId).toMatch(/^ada_/);
	// Used up, the link too.
	expect((await approve(await connect(), mail.token)).error.code).toBe(DENIED);
	for (const origin of ['http://localhost:8787', null]) expect((await auth(await connect({ origin }), { scheme: 'token', token: signedUp.token })).result.you.user_id).toBe(userId);
	// It is the account's only sign-in, so it stays.
	expect((await command(proposer, '/logins')).notice).toContain(`1. Email address \`${email}\``);
	expect((await command(proposer, '/logins remove 1')).reply.error.code).toBe(DENIED);

	// The link works on any connection not signed in, by either scheme, and a code with `state` as well.
	const byLink = await propose(await connect({ origin: null }), email, { state: newState() });
	expect(byLink.text).toContain(`sign in to Apron Demo as ${userId}`);
	expect((await auth(await connect({ origin: null }), { scheme: 'token', token: byLink.token })).result).toMatchObject({ you: { user_id: userId }, token: expect.stringMatching(/^apron_session_/) });
	const typedState = newState();
	const typed = await propose(await connect(), email, { state: typedState });
	const elsewhere = await connect();
	expect((await approve(elsewhere, typed.code, { state: newState() })).error.code).toBe(DENIED);
	expect((await approve(elsewhere, typed.token, { state: newState() })).error.code).toBe(DENIED);
	expect((await approve(elsewhere, typed.code, { state: typedState })).result.you.user_id).toBe(userId);

	// A guest can't be moved into an account, by its own code or another's link (§4.11.3); it signs up on a new connection.
	const guest = await connect();
	await auth(guest, { scheme: 'guest' });
	const guestState = newState();
	const guests = await propose(guest, address(), { state: guestState });
	expect((await approve(guest, guests.code)).error).toMatchObject({ code: DENIED, message: expect.stringContaining('on a new connection') });
	expect((await approve(await signedIn(`busy_${crypto.randomUUID().slice(0, 6)}`), guests.token)).error.code).toBe(DENIED);
	expect((await approve(await connect(), guests.code, { state: guestState })).result.you.user_id).toMatch(/^member_/);
});

it('counts sign-ins by method: a new account, a login and an addition, but no resumed session, guest or refusal', async () => {
	const metrics = await objectMetrics();
	const counted = () => metrics.of('sign_in').map((point) => point.blobs.slice(1));
	const email = address();
	const proposer = await connect();
	const mail = await propose(proposer, email, { name: 'Ada' });
	expect((await approve(proposer, wrongFor(mail.code))).error.code).toBe(DENIED);
	expect(counted()).toEqual([]);
	const made = (await approve(proposer, mail.code)).result;
	const userId: string = made.you.user_id;
	expect(counted()).toEqual([['email', 'new']]);
	// A client that kept its session presents it at every connection: not a login.
	expect((await auth(await connect(), { scheme: 'token', token: made.token })).result.you.user_id).toBe(userId);
	expect((await auth(await connect(), { scheme: 'guest' })).result.you.user_id).toMatch(/^guest_/);
	expect(counted()).toHaveLength(1);
	const again = await connect();
	expect((await approve(again, (await propose(again, email)).code)).result.you.user_id).toBe(userId);
	const adder = `adder_${crypto.randomUUID().slice(0, 6)}`;
	const other = await signedIn(adder);
	expect((await approve(other, (await propose(other, address())).code)).result.you.user_id).toBe(adder);
	expect(counted()).toEqual([['email', 'new'], ['email', 'login'], ['email', 'add']]);
});

it('cancels a proposal after a few failures from any connections, at once or in turn, and when a new one replaces it', async () => {
	const email = address();
	const state = newState();
	const first = await connect();
	const mail = await propose(first, email, { state });
	// Guesses from any connections all count (§4.11.1), even begun together, which sockets here never quite are.
	const guess = wrongFor(mail.code);
	expect((await approve(await connect(), guess, { state })).error.message).toMatch(/not the one in the email/);
	await runInDurableObject(stub(), (instance) => Promise.allSettled(Array.from({ length: POLICY.maxFailures - 1 }, () => (instance as unknown as Runtime).takeEmailProposal({ tier: 'pending' }, guess, state))));
	expect((await approve(first, mail.code)).error.message).toMatch(/invalid or expired/);
	expect((await approve(await connect(), mail.token)).error.code).toBe(DENIED);

	// A new proposal replaces the connection's last, here under the same `state`, whose old expiry entry must not end it.
	// Each pending record has the one expiry entry to sweep, whatever it replaced or was used up before it.
	const settled = async () => {
		const { records, entries } = await runInDurableObject(stub(), async (_instance, ctx) => ({
			records: [...(await ctx.storage.list({ prefix: 'signin-email:' })).keys()],
			entries: [...(await ctx.storage.list<{ key: string }>({ prefix: 'signin-expiry:' })).values()].map((entry) => entry.key).filter((key) => key.startsWith('signin-email:')),
		}));
		expect(entries.sort()).toEqual(records.sort());
	};
	const again = await propose(first, email, { state });
	await settled();
	expect((await approve(await connect(), mail.token)).error.code).toBe(DENIED);
	const other = await propose(first, email);
	expect(other.link).toBeUndefined();
	expect((await approve(await connect(), again.token)).error.code).toBe(DENIED);
	expect((await approve(first, other.code)).result.you.user_id).toBeTruthy();
	await settled();
	// A failed send says so, a recipient the mail service blocks apart, and the next proposal works.
	const unlucky = await connect();
	const metrics = await objectMetrics();
	const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
	onTestFinished(() => warned.mockRestore());
	sendFails = 'E_INTERNAL_SERVER_ERROR';
	expect((await auth(unlucky, { scheme: 'email', email })).error).toMatchObject({ code: -32603, message: 'Email could not be sent, try again later' });
	sendFails = 'E_RECIPIENT_SUPPRESSED';
	expect((await auth(unlucky, { scheme: 'email', email })).error).toMatchObject({ code: DENIED, message: expect.stringMatching(/^Email to this address bounced or was reported as spam/) });
	sendFails = '';
	// Counted by what the email was for, as one that is sent is, and why it failed.
	expect(metrics.points.filter((point) => point.blobs[0].startsWith('email')).map((point) => point.blobs)).toEqual([['email_failed', 'sign-in', 'E_INTERNAL_SERVER_ERROR'], ['email_failed', 'sign-in', 'E_RECIPIENT_SUPPRESSED']]);
	const logged = warned.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('email_send_failed')).map((line) => JSON.parse(line));
	expect(logged).toEqual(['E_INTERNAL_SERVER_ERROR', 'E_RECIPIENT_SUPPRESSED'].map((code) => ({ event: 'email_send_failed', kind: 'sign-in', code, error: 'no route to [address]' })));
	expect((await approve(unlucky, (await propose(unlucky, email)).code)).result.you.user_id).toBeTruthy();
});

it('adds an address to an account, replaces it, and follows the account through /rename, /invite-reset and /purge', async () => {
	const userId = `adder_${crypto.randomUUID().slice(0, 6)}`;
	const [email, replacement] = [address(), address()];
	const peer = await signedIn(userId);
	const watcher = await signedIn(userId);
	const told = async () => (await until(watcher, (frame) => frame.params?.from?.user_id === '~private' && /was added/.test(frame.params.body.text))).frame.params.body.text as string;
	const ownerOf = async (mailed: string) => {
		const asker = await connect();
		const mail = await propose(asker, mailed);
		return { mail, peer: asker, you: (await approve(asker, mail.code)).result.you.user_id as string };
	};

	// Approved only on a connection of the account that asked (§4.11.3), and answered with `you`.
	const mail = await propose(peer, email, { state: newState() });
	expect(mail.text).toContain(`add this address to ${userId}`);
	expect((await approve(await connect(), mail.token)).error.code).toBe(DENIED);
	expect((await approve(watcher, mail.token)).result).toEqual({ you: expect.objectContaining({ user_id: userId }) });
	expect((await command(peer, '/logins')).notice).toMatch(new RegExp(`2\\. Email address \`${email}\``));
	expect((await ownerOf(email)).you).toBe(userId);
	// Proposing it again has nothing to approve, so it sends nothing.
	const sent = outbox.length;
	expect((await auth(peer, { scheme: 'email', email })).result).toEqual({});
	expect(outbox.length).toBe(sent);

	// Removed, it is told so, in case its owner didn't do that; then it is added again.
	const notice = { to: email, from: { email: 'login@demo.test', name: 'Apron Demo' } };
	await command(peer, '/logins remove 2');
	expect(outbox.at(-1)).toMatchObject({ ...notice, subject: 'Your Apron Demo sign-in email was removed' });
	expect((await approve(watcher, (await propose(watcher, email)).code)).result.you.user_id).toBe(userId);

	// One address an account: another takes its place, even at the cap on sign-ins, and the other connections and the old address are told.
	const fill = (id: string, count: number) => runInDurableObject(stub(), (instance) => {
		for (let n = 0; n < count; n++) (instance as unknown as Runtime).store.credentials.add({ userId: id, userHandle: 'unused', credential: { credentialId: `cred-${id}-${n}`, userId: id, publicKey: 'AAAA', counter: 0 }, now: Date.now(), ipKey: `fill-${id}` });
	});
	await fill(userId, 6);
	// They are told even when the connection that did it, with a stolen session say, closes at once.
	const thief = await signedIn(userId);
	const { token: swap } = await propose(thief, replacement, { state: newState() });
	thief.send({ id: 'swap', method: 'auth', params: { scheme: 'email', token: swap } });
	thief.close();
	expect(await told()).toContain(`An email address was added to your account's sign-ins from another connection, replacing the email address \`${email}\`.`);
	expect(outbox.at(-1)).toMatchObject({ ...notice, subject: 'Your Apron Demo sign-in email was replaced' });
	expect(outbox.at(-1)!.text).toContain(`no longer signs in to Apron Demo as ${userId}. It was replaced with another one.`);
	// The new address stays between the account's owner and its reader.
	expect(JSON.stringify(outbox.at(-1))).not.toContain(replacement);
	const logins = (await command(watcher, '/logins')).notice;
	expect([logins.includes(replacement), logins.includes(email)]).toEqual([true, false]);

	// One another account holds is refused when approved, not when proposed (§4.11.3); bots and `admin` take none.
	const otherId = `other_${crypto.randomUUID().slice(0, 6)}`;
	const other = await signedIn(otherId);
	expect((await approve(other, (await propose(other, replacement)).code)).error).toMatchObject({ code: DENIED, message: 'This sign-in already belongs to an account' });
	await fill(otherId, 7);
	expect((await auth(other, { scheme: 'email', email: address() })).error).toMatchObject({ code: DENIED, message: 'Accounts hold at most 8 passkeys and other sign-ins' });
	const boss = await connect();
	await auth(boss, { scheme: 'token', token: ADMIN_TOKEN });
	expect((await auth(boss, { scheme: 'email', email: address() })).error.code).toBe(DENIED);

	// The address is the account's own sign-in: it moves with /rename, and goes with /invite-reset and /purge.
	const renamed = `${userId}x`;
	expect((await command(boss, `/rename ${userId} ${renamed}`)).reply.result).toBeDefined();
	expect((await ownerOf(replacement)).mail.text).toContain(`as ${renamed}`);
	const racing = await connect();
	const raced = await propose(racing, replacement);
	const renamedPeer = await connect();
	await auth(renamedPeer, { scheme: 'token', token: await runInDurableObject(stub(), (instance) => (instance as unknown as Runtime).issueSession(renamed, undefined, Date.now())) });
	const planted = await propose(renamedPeer, address(), { state: newState() });
	const reset = await command(boss, `/invite-reset ${renamed}`);
	// An addition proposed before the reset is not approved after it, by the account's owner either.
	const back = await connect();
	expect((await auth(back, { scheme: 'token', token: /^```\n(\S+)\n```$/m.exec(reset.notice)![1] })).result.you.user_id).toBe(renamed);
	expect((await approve(back, planted.token)).error).toMatchObject({ code: DENIED, message: 'Your account changed, request a new email' });
	expect((await approve(racing, raced.code)).result.you.user_id).not.toBe(renamed);
	const anew = await ownerOf(replacement);
	expect(anew.mail.text).toContain(`as ${anew.you}`);
	expect(anew.you).not.toBe(renamed);
	expect((await command(boss, `/purge ${anew.you}`)).reply.result).toBeDefined();
	// An addition being proposed as the reset lands isn't stored, which would bind it to the account after the reset.
	await signedIn(otherId);
	const quiet = outbox.length;
	await runInDurableObject(stub(), async (instance, ctx) => {
		const runtime = instance as unknown as Runtime;
		const socket = ctx.getWebSockets().find((entry) => (entry.deserializeAttachment() as { userId?: string }).userId === otherId)!;
		const attachment = socket.deserializeAttachment() as Record<string, unknown>;
		const proposing = runtime.handleEmailProposal(socket, structuredClone(attachment), { id: 'late', method: 'auth', params: { scheme: 'email', email: address() } });
		runtime.store.credentials.resetAuth({ userId: otherId });
		runtime.closePolicy(socket, attachment, 1008, 'reset');
		await proposing;
	});
	expect(outbox.length).toBe(quiet);
	const last = await ownerOf(replacement);
	expect(last.mail.text).toContain('create an account');
	// A reset that lands while an approval is issuing its session signs nobody in.
	await runInDurableObject(stub(), (instance) => {
		const runtime = instance as unknown as Runtime;
		runtime.issueSession = async function (this: Runtime, ...input) {
			delete (this as Partial<Runtime>).issueSession;
			this.store.credentials.resetAuth({ userId: last.you });
			return await this.issueSession(...input);
		};
	});
	const late = await connect();
	expect((await approve(late, (await propose(late, replacement)).code)).error).toMatchObject({ code: DENIED, message: 'This sign-in is no longer on the account' });
	expect((await request(late, crypto.randomUUID(), 'me', {})).error.code).toBe(DENIED);
});

it('limits emails by address and network, refuses malformed proposals before sending, and is unsupported without a sender', async () => {
	await configure({});
	const email = address();
	const tagged = (tag: string) => email.replace('@', `+${tag}@`);
	for (let count = 0; count < POLICY.sendsPerAddressDay; count++) await propose(await connect(), count ? tagged(`t${count}`) : email);
	expect((await auth(await connect(), { scheme: 'email', email: tagged('more') })).error).toMatchObject({ code: -32002, message: 'Sign-in emails to this address are used up for today' });
	// A network's burst of three, then one a minute.
	const at = ip();
	for (let count = 0; count < 3; count++) await propose(await connect({ at }), address());
	expect((await auth(await connect({ at }), { scheme: 'email', email: address() })).error).toMatchObject({ code: -32002, message: 'Sign-in emails are limited for this network' });
	// An IPv6 /48 shares one count across its /56s; another /48 has its own.
	await configure({ sendsPerPrefixDay: 2 });
	for (const subnet of ['100', '200']) await propose(await connect({ at: `2001:db8:1:${subnet}::1` }), address());
	expect((await auth(await connect({ at: '2001:db8:1:300::1' }), { scheme: 'email', email: address() })).error).toMatchObject({ code: -32002, message: 'Sign-in emails are used up for this network today' });
	await propose(await connect({ at: '2001:db8:2:100::1' }), address());

	const sent = outbox.length;
	for (const params of [{}, { email: 7 }, { email: 'Ada <ada@example.com>' }, { email, state: 'too-short' }]) {
		expect((await auth(await connect(), { scheme: 'email', ...params })).error.code, JSON.stringify(params)).toBe(-32602);
	}
	const guest = await connect();
	await auth(guest, { scheme: 'guest' });
	expect((await auth(guest, { scheme: 'email', email: address() })).error).toMatchObject({ code: -32602, message: "Send state with a guest's request, to use its code on a new connection" });
	expect((await approve(await connect(), 'Hk41x9')).error.code).toBe(DENIED);
	await configure(null);
	const bare = await open({ ip: ip() });
	peers.push(bare);
	expect((await greeting(bare)).server.params.auth).toEqual(['webauthn', 'token', 'guest']);
	for (const params of [{ email }, { token: '123456' }]) expect((await auth(bare, { scheme: 'email', ...params })).error.code).toBe(-32601);
	expect(outbox.length).toBe(sent);
});

it('keeps to the access mode: a new address waits in the lobby, and makes no account where the server is invite-only', async () => {
	const setAccess = (access: string) => runInDurableObject(stub(), (instance) => {
		const runtime = instance as unknown as Runtime;
		runtime.config = { ...runtime.config, access };
		runtime.lobbyReady = false;
		runtime.applyAccess();
	});
	const [member, newcomer, stranger] = [address(), address(), address()];
	const signIn = async (email: string) => {
		const peer = await connect();
		return approve(peer, (await propose(peer, email, { name: 'Ada' })).code);
	};
	try {
		expect((await signIn(member)).result.you.roles ?? []).toEqual([]);
		await setAccess('lobby');
		expect((await signIn(newcomer)).result.you.roles).toEqual(['waiting']);
		expect((await signIn(member)).result.you.roles ?? []).toEqual([]);

		await setAccess('private');
		const bare = await open({ ip: ip() });
		peers.push(bare);
		const { auth: schemes, signup } = (await greeting(bare)).server.params;
		expect(schemes).toContain('email');
		expect(schemes).not.toContain('guest');
		expect(signup).toEqual(['token']);
		expect((await signIn(member)).result.token).toBeTruthy();
		// The proposal's result is any other's, so that it tells nobody who has an account: approved, an address with no
		// account is refused as invite-only, and the waiting account lobby mode left is told it waits to be welcomed in,
		// as at any sign-in (SPEC.md, Access modes; the Go server's meaning), only to whoever got the address's code.
		expect((await signIn(stranger)).error).toMatchObject({ code: DENIED, message: expect.stringContaining('invite-only') });
		expect((await signIn(newcomer)).error).toEqual({ code: DENIED, message: 'Your account is waiting for an admin or mod to welcome you in' });
	} finally {
		await setAccess('public');
	}
	// Nothing was made for the stranger: the same address signs up now.
	expect((await propose(await connect(), stranger)).text).toContain('create an account');
});
