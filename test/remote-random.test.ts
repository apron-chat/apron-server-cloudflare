import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { sqliteOf } from '../src/store/open';
import { connect as open, request, type Frame, type Peer } from './helpers/socket';

// Two whole servers, each its own Durable Object, an owner and a mirror (extension
// `ext:remote`), whose dials and webhook calls reach each other through a stand-in
// `fetch`: random work of both servers' users, with the connection cut, the owner away
// and the mirror evicted at random, then the two sides compared. Two short runs;
// HISTORY_RUNS=<n> makes n long ones, with evictions (ten seconds each) too, from HISTORY_SEED on. A seed gives the same work,
// though not the same timing.

vi.mock('../src/config', async (original) => {
	const real = await original<typeof import('../src/config')>();
	return { ...real, loadConfig: (env: never) => ({ ...real.loadConfig(env), ...(globalThis as any).startAs }) };
});

const { HISTORY_SEED, HISTORY_RUNS } = env as unknown as Record<string, string | undefined>;
const SEED = Number(HISTORY_SEED ?? 1), LONG = !!HISTORY_RUNS, RUNS = Number(HISTORY_RUNS ?? 2);

const O_ADDR = 'wss://demo.test/ws';
const M_ADDR = 'wss://m.example/ws';
const ADMIN = 'admin-token-0123456789abcdef';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let ips = 1;
let ids = 1;

/** Lifts the limits on posting, rooms and history, which are not what is tested. */
function loosen(instance: any): void {
	const sql = sqliteOf(instance.store) as any;
	const many = Object.fromEntries(Object.keys(sql.config).filter((key) => /Posts(PerMinute|PerDay)$|^historyRequests.*Minute$|^historyBurst/.test(key)).map((key) => [key, 100_000]));
	sql.config = { ...sql.config, ...many };
	instance.config = { ...instance.config, limits: { ...instance.config.limits, roomListRequestsPerUserMinute: 1_000, framesPerConnectionMinute: 10_000, framesPerIpMinute: 100_000, globalFramesPerMinute: 100_000 } };
}

/** The two servers, and what each has. */
class Pair {
	readonly o = `o-${crypto.randomUUID()}`;
	readonly m = `m-${crypto.randomUUID()}`;
	/** The mirror's open sockets to the owner, on the mirror's side. */
	readonly links = new Set<WebSocket>();
	ownerUp = true;
	mirrorUp = false;
	ownerPeers = new Map<string, Peer>();
	mirrorPeers = new Map<string, Peer>();
	private oTokens = new Map<string, string>([['admin', ADMIN]]);
	private mTokens = new Map<string, string>([['admin', ADMIN]]);
	constructor(readonly linger: number) {}

	async start(): Promise<void> {
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init: any) => {
			const url = new URL(typeof input === 'string' ? input : input.url);
			if (url.host === 'demo.test') {
				if (!this.ownerUp) return new Response('down', { status: 503 });
				const response = await env.DEMO.getByName(this.o).fetch('https://demo.test/ws', { headers: { Upgrade: 'websocket', 'X-Apron-Trusted-IP-Key': 'm'.repeat(22) } });
				const socket = response.webSocket;
				if (socket) {
					this.links.add(socket);
					socket.addEventListener('close', () => this.links.delete(socket));
				}
				return response;
			}
			if (url.host === 'm.example') {
				if (!this.mirrorUp) return new Response('down', { status: 503 });
				const headers = new Headers(init?.headers);
				return env.DEMO.getByName(this.m).fetch(new Request(`https://remote.internal/__remote/wake/${url.pathname.split('/').pop()}`, { method: 'POST', headers, body: init?.body }));
			}
			return new Response('nowhere', { status: 503 });
		});
		(globalThis as any).startAs = { remoteSelf: M_ADDR, remoteLingerMs: this.linger, adminToken: ADMIN };
		await this.in('o', (i) => {
			i.config = { ...i.config, remoteSelf: O_ADDR };
			loosen(i);
			i.remote = new i.remote.constructor(i.federationHost(O_ADDR));
		});
		await this.wakeMirror();
	}
	private async wakeMirror(): Promise<void> {
		await this.in('m', loosen);
		this.mirrorUp = true;
	}
	async evictMirror(): Promise<void> {
		this.mirrorUp = false;
		for (const p of this.mirrorPeers.values()) p.close();
		this.mirrorPeers.clear();
		// Not one with a timer of up to ten seconds, such as a dial's, that outlasts the wait for it: that one goes on.
		await evictDurableObject(env.DEMO.getByName(this.m), { webSockets: 'close' } as never).catch(() => undefined);
		this.links.clear();
		await this.wakeMirror();
	}
	/** Ends the mirror's connections, as a network does. */
	cut(): void {
		for (const socket of this.links) { try { socket.close(1001, 'cut'); } catch { /* closed */ } }
	}
	private async dial(server: string, token: string): Promise<Peer> {
		const peer = await open({ stub: env.DEMO.getByName(server), ip: String(ips++).padStart(22, 'p'), origin: null });
		await peer.next();
		const reply = await request(peer, 'auth', 'auth', { scheme: 'token', token });
		if (!reply.result?.you) throw new Error(JSON.stringify(reply));
		return peer;
	}
	async owner(user = 'admin'): Promise<Peer> { return this.peer(this.o, this.ownerPeers, this.oTokens, user); }
	async mirror(user = 'admin'): Promise<Peer> { return this.peer(this.m, this.mirrorPeers, this.mTokens, user); }
	private async peer(server: string, peers: Map<string, Peer>, tokens: Map<string, string>, user: string): Promise<Peer> {
		const have = peers.get(user);
		if (have && !have.closed()) return have;
		let token = tokens.get(user);
		if (!token) {
			const { skipped } = await this.command(await this.peer(server, peers, tokens, 'admin'), 'general', `/invite-token ${user}`);
			token = skipped.match(/(apron_invite_[A-Za-z0-9_-]{43})/)?.[1];
			if (!token) throw new Error(skipped);
			tokens.set(user, token);
		}
		const peer = await this.dial(server, token);
		peers.set(user, peer);
		return peer;
	}
	async command(peer: Peer, roomId: string, text: string): Promise<{ frame: Frame; skipped: string }> {
		const skipped: Frame[] = [];
		const on = (event: MessageEvent) => { skipped.push(JSON.parse(String(event.data))); };
		peer.socket.addEventListener('message', on as never);
		const frame = await this.ask(peer, 'command', { room_id: roomId, body: { text } });
		peer.socket.removeEventListener('message', on as never);
		if (frame.error) throw new Error(`${text}: ${JSON.stringify(frame.error)}`);
		return { frame, skipped: skipped.filter((f) => f.method === 'message' && f.params.from.user_id === '~private').map((f) => f.params.body.text).join('\n') };
	}
	async ask(peer: Peer, method: string, params: Record<string, unknown>): Promise<Frame> {
		const id = `${method}-${ids++}`;
		return new Promise((resolve) => {
			const on = (event: MessageEvent) => { const f = JSON.parse(String(event.data)); if (f.id === id) { peer.socket.removeEventListener('message', on as never); resolve(f); } };
			peer.socket.addEventListener('message', on as never);
			peer.socket.addEventListener('close', () => resolve({ id, error: 'closed' }));
			peer.send({ id, method, params });
		});
	}
	async must(peer: Peer, method: string, params: Record<string, unknown>): Promise<any> {
		const f = await this.ask(peer, method, params);
		if (f.error) throw new Error(`${method} ${JSON.stringify(params)}: ${JSON.stringify(f.error)}`);
		return f.result;
	}
	/** Shares the owner's room; its mirror room's ID. */
	async share(roomId: string): Promise<string> {
		const text = (await this.command(await this.owner(), roomId, `/remote invite ${M_ADDR}`)).skipped;
		const link = text.match(/`(https:\/\/link[^`]+|apron:[^`]+)`/)![1];
		await this.command(await this.mirror(), 'general', `/remote connect ${link}`);
		const state = await this.state();
		return state.rooms.filter((r: any) => r.owner_room === roomId && !r.unshared).at(-1).room_id;
	}
	in<T>(which: 'o' | 'm', fn: (instance: any, state: DurableObjectState) => T | Promise<T>): Promise<T> {
		return (runInDurableObject as any)(env.DEMO.getByName(this[which]), fn);
	}
	state(): Promise<any> { return this.in('m', (i) => JSON.parse(JSON.stringify(i.store.remote.mirror()))); }
	alarm(): Promise<void> { return this.in('m', (i) => i.remote.onAlarm(Date.now())); }
	/** Waits until the mirror has read all, and nothing waits. */
	async settle(ms = 20_000): Promise<string | undefined> {
		const end = Date.now() + ms;
		let why = '';
		let calm = 0;
		while (Date.now() < end) {
			const now = await this.state();
			const cursor = now.servers[O_ADDR]?.cursor ?? 0;
			const head = await this.in('o', (i, s) => Number(s.storage.sql.exec("SELECT MAX(r.log_id) AS n FROM records r WHERE r.room_id IN (SELECT room_id FROM memberships WHERE user_id IN (SELECT user_id FROM identities WHERE ext_json LIKE '%m.example%' AND user_id NOT LIKE '%@%'))").one().n));
			const filling = now.rooms.filter((r: any) => r.filling || r.members);
			const queued = now.servers[O_ADDR]?.memberships ?? [];
			why = JSON.stringify({ cursor, head, filling, queued });
			if (cursor >= head && !filling.length && !queued.length) { if (++calm >= 3) return undefined; } else calm = 0;
			await sleep(100);
		}
		return why;
	}
	/** What a server's database holds now of its rooms, members, messages and reactions. */
	dump(which: 'o' | 'm'): Promise<Dump> {
		return this.in(which, (_i, s) => {
			const all = (q: string) => s.storage.sql.exec(q).toArray() as any[];
			const rooms: Dump['rooms'] = {};
			for (const r of all('SELECT room_id, parent_room_id, fields_json, record_log_id FROM rooms')) rooms[r.room_id] = { parent: r.parent_room_id ?? undefined, title: JSON.parse(r.fields_json).title, members: [] };
			for (const r of all('SELECT room_id, user_id FROM memberships ORDER BY user_id')) rooms[r.room_id]?.members.push(r.user_id);
			const messages: Dump['messages'] = {};
			for (const r of all('SELECT m.message_id, r.log_id, r.record_json FROM message_state m JOIN records r ON r.room_id = m.room_id AND r.log_id = m.latest_log_id')) {
				const x = JSON.parse(r.record_json);
				messages[r.message_id] = { room: x.room_id, log: Number(r.log_id), from: x.from.user_id, deleted: !!x.deleted, text: x.body?.text, reply: x.reply_to?.message_id, sets: {} };
			}
			for (const r of all('SELECT message_id, user_id, emojis_json FROM reaction_state')) { const e = JSON.parse(r.emojis_json); if (e.length && messages[r.message_id]) messages[r.message_id].sets[r.user_id] = e.sort(); }
			const names: Dump['names'] = {};
			for (const r of all('SELECT user_id, name FROM identities')) names[r.user_id] = r.name;
			const copies: Dump['copies'] = {};
			if (which === 'm' && all("SELECT 1 FROM sqlite_master WHERE name = 'remote_copies'").length) for (const r of all('SELECT * FROM remote_copies')) copies[r.original_id] = { id: r.message_id, seen: r.seen, hidden: !!r.hidden };
			return { rooms, messages, names, copies };
		});
	}
	/** How the mirror's rooms differ from the owner's. */
	async compare(): Promise<string[]> {
		const [o, m, state] = [await this.dump('o'), await this.dump('m'), await this.state()];
		const out: string[] = [];
		const there = (u: string) => (u.endsWith('@m.example') ? u.slice(0, -10) : `${u}@demo.test`);
		const local = new Map<string, { id: string; start: number }>();
		for (const r of state.rooms) if (!r.unshared) {
			local.set(r.owner_room, { id: r.room_id, start: r.start });
			for (const [t, id] of Object.entries(r.threads)) if (!r.stopped?.includes(t)) local.set(t, { id: id as string, start: r.start });
			for (const [id, x] of Object.entries(o.rooms)) if (x.parent === r.owner_room && !r.threads[id]) out.push(`thread ${id} ${x.title} has no mirror thread`);
		}
		const link = (u: string) => u.startsWith('link');
		for (const [id, l] of local) {
			const a = o.rooms[id], b = m.rooms[l.id];
			if (!a || !b) { out.push(`room ${id} -> ${l.id}: ${a ? 'no mirror' : 'gone at owner'}`); continue; }
			if (a.title !== b.title && a.parent) out.push(`title ${id}: ${a.title} / ${b.title}`);
			// This server's own users are in its room only if they joined it here; the owner joins them as they write.
			const extra = b.members.filter((u) => !u.includes('@') && !a.members.includes(`${u}@m.example`));
			if (extra.length) out.push(`members of ${a.title}: ${extra} not in it at the owner`);
			const want = a.members.filter((u) => !link(u) && !u.includes('@')).map(there).sort().join(), have = b.members.filter((u) => !link(u) && u.includes('@')).sort().join();
			if (want !== have) out.push(`members of ${a.title}: owner ${want} / mirror ${have}`);
		}
		const roomIds = new Map([...local].map(([k, v]) => [k, v.id]));
		for (const [id, x] of Object.entries(o.messages)) {
			const home = local.get(x.room); const c = m.copies[id]; const y = c && m.messages[c.id];
			const say = (w: string) => out.push(`${w}: ${id} "${x.text}" by ${x.from} in ${o.rooms[x.room]?.title}${x.deleted ? ' deleted' : ''} log ${x.log} / ${y ? `"${y.text}" by ${y.from} in ${m.rooms[y.room]?.title}${y.deleted ? ' deleted' : ''} seen ${c.seen}` : 'none'}`);
			if (home && !x.deleted) {
				if (!y) { if (x.log > home.start) say('missing'); continue; }
				if (x.log <= home.start) continue;
				if (y.deleted) { say('wrongly deleted'); continue; }
				if (y.room !== home.id) say('wrong room');
				if (y.text !== x.text) say('wrong text');
				if (y.from !== there(x.from)) say('wrong author');
				const want = JSON.stringify(Object.entries(x.sets).map(([u, e]) => [there(u), e]).sort()), have = JSON.stringify(Object.entries(y.sets).sort());
				if (want !== have) say(`reactions ${want} ${have}`);
				const reply = x.reply && m.copies[x.reply]?.id;
				if (reply && y.reply && reply !== y.reply) say('wrong reply');
			} else if (y && !y.deleted && [...roomIds.values()].includes(y.room)) say('should be gone');
		}
		const known = new Set(Object.values(m.copies).map((c) => c.id));
		for (const [id, y] of Object.entries(m.messages)) if ([...roomIds.values()].includes(y.room) && !known.has(id) && !y.from.startsWith('~')) out.push(`no original: ${id} "${y.text}"`);
		for (const [u, name] of Object.entries(o.names)) if (u.endsWith('@m.example') && u !== 'admin@m.example' && m.names[there(u)] !== undefined && m.names[there(u)] !== name) out.push(`name of ${u}: ${name} / ${m.names[there(u)]}`);
		return out;
	}
	async stop(): Promise<void> {
		for (const p of [...this.ownerPeers.values(), ...this.mirrorPeers.values()]) p.close();
		await this.in('m', (i) => i.store.remote.setMirror({ rooms: [], servers: {} })).catch(() => undefined);
		this.cut();
		vi.restoreAllMocks();
	}
}

interface Dump {
	rooms: Record<string, { parent?: string; title: string; members: string[] }>;
	messages: Record<string, { room: string; log: number; from: string; deleted: boolean; text?: string; reply?: string; sets: Record<string, string[]> }>;
	names: Record<string, string>;
	copies: Record<string, { id: string; seen: number; hidden: boolean }>;
}

/** Random numbers from a seed (mulberry32). */
function randomFrom(seed: number): () => number {
	let a = seed * 2654435761 >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Does `steps` random things on the two servers; gives how they differ once all is read, and what was done. */
async function run(seed: number, steps: number): Promise<{ diffs: string[]; log: string[] }> {
	const random = randomFrom(seed);
	const pick = <T,>(list: T[]): T => list[Math.floor(random() * list.length)];
	const p = new Pair(random() < 0.5 ? 150 : 3_000);
	const log: string[] = [];
	const note = (what: string) => { log.push(`${new Date().toISOString().slice(17, 23)} ${what}`); };
	try {
		await p.start();
		const admin = await p.owner();
		const room = async (title: string, parent?: string) => (await p.must(admin, 'room_set', { title, ...(parent ? { parent_room_id: parent } : {}) })).room_id as string;
		// A is shared, B now and then, and X never.
		const A = await room('A'), B = await room('B'), X = await room('X');
		const spots = [A, B, X, await room('A1', A), await room('A2', A), await room('B1', B)];
		const theirs = ['carol', 'dan'], ours = ['bob', 'eve'];
		for (const user of theirs) for (const spot of spots) await p.must(await p.owner(user), 'room_join', { room_id: spot });
		for (const user of ours) await p.mirror(user);
		const shared = new Map([[A, await p.share(A)]]);
		let sharing = false;
		const shareB = () => {
			sharing = true;
			note('CONNECT B');
			jobs.push(p.share(B).then((id) => { shared.set(B, id); note('CONNECTED B'); }, (error) => { sharing = false; note(`  connect failed: ${error}`); }));
		};
		const jobs: Array<Promise<unknown>> = [];
		/** The messages each side's users sent, on their own server. */
		const said: Array<{ id: string; by: string }> = [];
		const mine: Array<{ id: string; by: string }> = [];
		let n = 0;
		/** Sends a request and goes on without its answer. */
		const go = (peer: Promise<Peer>, by: string, method: string, params: Record<string, unknown>, then: (result: any) => void = () => undefined) => {
			const what = `${by} ${method} ${JSON.stringify(params)}`;
			note(what);
			jobs.push(peer.then((socket) => Promise.race([p.ask(socket, method, params), sleep(45_000).then((): Frame => ({ error: 'no answer' }))])).then((frame) => {
				if (frame.error) note(`  refused ${what}: ${JSON.stringify(frame.error).slice(0, 160)}`);
				else then(frame.result);
			}, (error) => note(`  failed ${what}: ${error}`)));
		};
		const joinOrLeave = () => (random() < 0.5 ? 'room_leave' : 'room_join');
		/** One of the mirror's rooms or threads that still mirrors. */
		const place = async () => pick((await p.state()).rooms.filter((r: any) => !r.unshared).flatMap((r: any) => [r.room_id, ...Object.values(r.threads)]) as string[]);
		const things: Array<[weight: number, thing: () => Promise<unknown> | void]> = [
			// The owner's users.
			[18, () => { const by = pick(theirs); go(p.owner(by), by, 'message', { room_id: pick(spots), body: { text: `o${n++}` }, ...(random() < 0.3 && said.length ? { reply_to: { message_id: pick(said).id } } : {}) }, (result) => said.push({ id: result.message_id, by })); }],
			// An edit, a move, or a restore of a deleted one.
			[10, () => { if (!said.length) return; const { id, by } = pick(said); go(p.owner(by), by, 'message', { room_id: pick(spots), message_id: id, body: { text: `e${n++}` } }); }],
			[6, async () => { if (!said.length) return; const { id, by } = pick(said); const who = pick([by, 'admin']); go(p.owner(who), who, 'message', { room_id: (await p.dump('o')).messages[id].room, message_id: id, deleted: true }); }],
			[8, () => { if (!said.length) return; const by = pick(theirs); go(p.owner(by), by, 'reactions', { message_id: pick(said).id, emojis: pick([['👍'], ['🎉', '👍'], []]) }); }],
			[4, () => { const by = pick(theirs); go(p.owner(by), by, 'room_set', { parent_room_id: pick([A, B]), title: `T${n++}` }, (result) => spots.push(result.room_id)); }],
			[6, () => { const by = pick(theirs); go(p.owner(by), by, joinOrLeave(), { room_id: pick(spots) }); }],
			[3, () => { const by = pick(theirs); go(p.owner(by), by, 'me', { name: `${by} ${n++}` }); }],
			// The mirror's.
			[13, async () => { const by = pick(ours); go(p.mirror(by), by, 'message', { room_id: await place(), body: { text: `m${n++}` } }, (result) => mine.push({ id: result.message_id, by })); }],
			[6, async () => { if (!mine.length) return; const { id, by } = pick(mine); go(p.mirror(by), by, 'message', { room_id: await place(), message_id: id, body: { text: `n${n++}` } }); }],
			[3, async () => { if (!mine.length) return; const { id, by } = pick(mine); go(p.mirror(by), by, 'message', { room_id: (await p.dump('m')).messages[id].room, message_id: id, deleted: true }); }],
			[4, async () => { const by = pick(ours), copies = Object.values((await p.dump('m')).copies); if (copies.length) go(p.mirror(by), by, 'reactions', { message_id: pick(copies).id, emojis: pick([['👀'], []]) }); }],
			[4, async () => { const by = pick(ours); go(p.mirror(by), by, joinOrLeave(), { room_id: await place() }); }],
			[1, () => { const by = pick(ours); go(p.mirror(by), by, 'me', { name: `${by} ${n++}` }); }],
			[1, () => { const by = pick(ours); go(p.mirror(by), by, 'room_set', { parent_room_id: pick([...shared.values()]), title: `U${n++}` }); }],
			// What goes wrong.
			[4, () => { note('CUT'); p.cut(); }],
			[2, () => {
				note('OWNER AWAY');
				p.ownerUp = false;
				p.cut();
				jobs.push(sleep(200 + random() * 2_000).then(() => { p.ownerUp = true; note('OWNER BACK'); }));
			}],
			[LONG ? 2 : 0, async () => { note('EVICT'); await p.evictMirror(); note('EVICTED'); }],
			// B shared, and not, by either side, and maybe again at once.
			[3, () => { if (!sharing) shareB(); }],
			[2, async () => {
				const local = shared.get(B);
				if (local === undefined) return;
				note('UNSHARE B');
				shared.delete(B);
				await (random() < 0.5 ? p.command(await p.mirror(), local, '/remote unshare') : p.command(await p.owner(), B, '/remote unshare')).catch((error) => note(`  ${error}`));
				sharing = false;
				if (random() < 0.7) shareB();
			}],
		];
		const total = things.reduce((sum, [weight]) => sum + weight, 0);
		for (let step = 0; step < steps; step += 1) {
			let at = random() * total;
			await things.find(([weight]) => (at -= weight) < 0)![1]();
			if (random() < 0.5) await sleep(random() * random() * 400);
		}
		p.ownerUp = true;
		await Promise.race([Promise.all(jobs), sleep(50_000).then(() => note('JOBS STILL OPEN'))]);
		await sleep(500);
		await p.alarm();
		const unsettled = await p.settle(40_000);
		await sleep(300);
		return { diffs: [...(unsettled ? [`not settled: ${unsettled}`] : []), ...await p.compare()], log };
	} finally {
		await p.stop();
	}
}

it('a mirror has what its owner has after random work, faults included', async () => {
	for (let seed = SEED; seed < SEED + RUNS; seed += 1) {
		const { diffs, log } = await run(seed, LONG ? 200 : 40);
		if (diffs.length) console.log(`HISTORY_SEED=${seed}\n${diffs.join('\n')}\n${log.join('\n')}`);
		expect(diffs, `seed ${seed}`).toEqual([]);
	}
}, LONG ? 3_600_000 : 60_000);
