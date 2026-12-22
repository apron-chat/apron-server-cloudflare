import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchEntry } from '../src/index';

afterEach(() => { vi.restoreAllMocks(); });

const headers = (ip: string) => ({ Upgrade: 'websocket', Origin: 'http://localhost:5173', 'CF-Connecting-IP': ip });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Runtime = { rescheduleAlarm(): Promise<void> };
type Point = { blobs: string[] };

/** The object's sockets it has not finished closing, whichever side closed them. */
const listed = (stub: DurableObjectStub) => runInDurableObject(stub, (_instance, state) => state.getWebSockets().length);

/** An entry Worker's env whose one object is `stub`, and what it writes to METRICS. */
function entry(stub: DurableObjectStub) {
	const points: Point[] = [];
	const waited: Promise<unknown>[] = [];
	const ctx = { waitUntil: (work: Promise<unknown>) => { waited.push(work); } } as unknown as ExecutionContext;
	const entryEnv = { ...env, DEMO: { getByName: () => stub }, METRICS: { writeDataPoint: (point: Point) => { points.push(point); } } } as unknown as Env;
	return { points, waited, ctx, entryEnv };
}

it('closes the connection the object accepted for a client that hung up during its upgrade, so the object lets go of it', async () => {
	const stub = env.DEMO.getByName(`abandoned-${crypto.randomUUID()}`);
	const client = new AbortController();
	let accepted = false;
	let gone = false;
	// The object has accepted the connection, and answers once its client is gone.
	await runInDurableObject(stub, (instance) => {
		const runtime = instance as unknown as Runtime;
		const reschedule = runtime.rescheduleAlarm.bind(runtime);
		vi.spyOn(runtime, 'rescheduleAlarm').mockImplementationOnce(async () => {
			accepted = true;
			while (!gone) await sleep(5);
			await reschedule();
		});
	});
	const { points, waited, ctx, entryEnv } = entry(stub);
	const request = new Request('https://demo.test/', { headers: headers('198.18.40.1') });
	// As an incoming request's signal: it tells of the client, and is not passed on to the object's request.
	Object.defineProperty(request, 'signal', { value: client.signal });
	const answer = fetchEntry(request, entryEnv, ctx).catch(() => undefined);
	while (!accepted) await sleep(5);
	client.abort();
	gone = true;
	await answer;
	await Promise.all(waited);
	for (let tries = 0; tries < 100 && await listed(stub); tries++) await sleep(10);
	expect(await listed(stub)).toBe(0);
	expect(points.map((point) => point.blobs)).toEqual([['upgrade_abandoned']]);
});

it('leaves the connection of a client still there alone', async () => {
	const stub = env.DEMO.getByName(`kept-${crypto.randomUUID()}`);
	const { points, waited, ctx, entryEnv } = entry(stub);
	const response = await fetchEntry(new Request('https://demo.test/', { headers: headers('198.18.40.2') }), entryEnv, ctx);
	await Promise.all(waited);
	expect(response.status).toBe(101);
	const greeted = new Promise((resolve) => response.webSocket!.addEventListener('message', resolve, { once: true }));
	response.webSocket!.accept();
	await greeted;
	expect(await listed(stub)).toBe(1);
	expect(points).toEqual([]);
	response.webSocket!.close(1000);
});

it('is told that the client hung up: the Worker runs with enable_request_signal', async () => {
	expect((await SELF.fetch('https://demo.test/')).status).toBeLessThan(500);
	// The runtime gives an incoming request a signal only with the flag, or from compatibility date 2026-11-17.
	expect((globalThis as unknown as { Cloudflare?: { compatibilityFlags?: Record<string, boolean> } }).Cloudflare?.compatibilityFlags?.enable_request_signal).toBe(true);
});
