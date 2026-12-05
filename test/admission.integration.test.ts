import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ADMISSION_BUDGET } from '../src/budget';
import { fetchEntry, resetLiveRefusals, resetObjectFull } from '../src/index';

function upgrade(ip: string, path = '/') {
	return new Request(`https://demo.test${path}`, {
		headers: { Upgrade: 'websocket', 'CF-Connecting-IP': ip },
	});
}

/**
 * Waits out the end of the current minute if it is near. The rate limiters
 * count in fixed 60-second periods, so a burst that straddles a period's end
 * is counted in two and never reaches its limit (a flaky 503 for the 429 a
 * test expects). Bursts here take well under a second, so the last three
 * seconds of a minute are waited out (within the test timeout).
 */
async function freshPeriod(): Promise<void> {
	const into = Date.now() % 60_000;
	if (into > 57_000) await new Promise((resolve) => setTimeout(resolve, 60_000 - into + 100));
}

// Use the real runtime limiter with no DO capability. Responses prove that
// rejection works even when contacting a Durable Object is impossible.
function withoutObject(extra: Partial<Env> = {}): Env {
	return { ...env, ALLOWED_ORIGINS: '*', DEMO: undefined, ...extra } as unknown as Env;
}

it('stops admission before the DO and before spending an attempt', async () => {
	const ip = '198.18.1.1';
	for (let i = 0; i <= ADMISSION_BUDGET.requestsPerIpMinute; i++) {
		const response = await fetchEntry(upgrade(ip), withoutObject({ ADMISSION: 'false' }));
		expect(response.status).toBe(503);
		expect(await response.text()).toContain('Server admission is closed');
	}
	const reopened = await fetchEntry(upgrade(ip), withoutObject());
	expect(await reopened.text()).toContain('Server capacity unavailable');
});

it('rejects excess attempts before requiring a DO binding and shares the two paths', async () => {
	await freshPeriod();
	const ip = '198.18.1.2';
	for (let i = 0; i < ADMISSION_BUDGET.requestsPerIpMinute; i++) {
		const response = await fetchEntry(upgrade(ip, i % 2 ? '/' : '/ws'), withoutObject());
		expect(await response.text()).toContain('Server capacity unavailable');
	}
	const denied = await fetchEntry(upgrade(ip), withoutObject());
	expect(denied.status).toBe(429);
	expect(denied.headers.get('Retry-After')).toBe(String(ADMISSION_BUDGET.workerWindowSeconds));
	expect(await denied.text()).toContain('Connection attempts exceeded');
	const other = await fetchEntry(upgrade('198.18.1.3'), withoutObject());
	expect(await other.text()).toContain('Server capacity unavailable');
});

it('groups IPv6 attempts by /56, ignoring supplied internal keys', async () => {
	await freshPeriod();
	for (let i = 0; i < ADMISSION_BUDGET.requestsPerIpMinute; i++) {
		const request = upgrade(`2001:db8:feed:1234::${i + 1}`);
		request.headers.set('X-Apron-Trusted-IP-Key', `forged-${i}`);
		expect(await (await fetchEntry(request, withoutObject())).text()).toContain('Server capacity unavailable');
	}
	expect((await fetchEntry(upgrade('2001:db8:feed:1234::ffff'), withoutObject())).status).toBe(429);
	// Another /64 of the same /56 shares the limit; another /56 does not.
	expect((await fetchEntry(upgrade('2001:db8:feed:12ff::1'), withoutObject())).status).toBe(429);
	expect(await (await fetchEntry(upgrade('2001:db8:feed:1334::1'), withoutObject())).text()).toContain('Server capacity unavailable');
});

it('limits a native IPv6 /48 across its /56s', async () => {
	await freshPeriod();
	const perAddress = ADMISSION_BUDGET.requestsPerIpMinute;
	const perPrefix = ADMISSION_BUDGET.requestsPerIpv6PrefixMinute;
	let sent = 0;
	for (let subnet = 0; sent < perPrefix; subnet++) {
		for (let i = 0; i < perAddress && sent < perPrefix; i++, sent++) {
			const response = await fetchEntry(upgrade(`2001:db8:cafe:${(subnet * 0x100).toString(16)}::${i + 1}`), withoutObject());
			expect(await response.text()).toContain('Server capacity unavailable');
		}
	}
	const denied = await fetchEntry(upgrade('2001:db8:cafe:ffff::1'), withoutObject());
	expect(denied.status).toBe(429);
	expect(denied.headers.get('Retry-After')).toBe(String(ADMISSION_BUDGET.workerWindowSeconds));
	expect(await (await fetchEntry(upgrade('2001:db8:cafd::1'), withoutObject())).text()).toContain('Server capacity unavailable');
});

it('stops passing attempts to the Durable Object past the location limit', async () => {
	// A stand-in for the location's limiter, so the suite's other attempts
	// in this minute do not count against it. It starts a few attempts short
	// of the limit: a thousand real attempts in a row take as long as the
	// test may on a slow runner, and the limit itself is the limiter's.
	const before = 3;
	let count = ADMISSION_BUDGET.objectRequestsPerLocationMinute - before;
	const LOCATION_ATTEMPTS = { limit: async ({ key }: { key: string }) => {
		expect(key).toBe('location');
		return { success: ++count <= ADMISSION_BUDGET.objectRequestsPerLocationMinute };
	} } as unknown as RateLimit;
	for (let i = 0; i < before; i++) {
		const response = await fetchEntry(upgrade(`198.19.${Math.floor(i / 250)}.${(i % 250) + 1}`), withoutObject({ LOCATION_ATTEMPTS }));
		expect(await response.text()).toContain('Server capacity unavailable');
	}
	const busy = await fetchEntry(upgrade('198.19.200.1'), withoutObject({ LOCATION_ATTEMPTS }));
	expect(busy.status).toBe(503);
	expect(busy.headers.get('Retry-After')).toBe(String(ADMISSION_BUDGET.workerWindowSeconds));
	expect(await busy.text()).toContain('Server is busy');
});

it('fails closed when a limiter binding is missing', async () => {
	for (const missing of ['CONNECTION_ATTEMPTS', 'PREFIX_ATTEMPTS', 'LOCATION_ATTEMPTS']) {
		const response = await fetchEntry(upgrade('198.18.1.4'), withoutObject({ [missing]: undefined }));
		expect(response.status).toBe(503);
		expect(await response.text()).toContain('Server admission unavailable');
	}
});

it('rejects malformed upgrades without consuming valid connection attempts', async () => {
	const ip = '198.18.1.5';
	for (let i = 0; i <= ADMISSION_BUDGET.requestsPerIpMinute; i++) {
		const invalid = new Request('https://demo.test/ws', { headers: { 'CF-Connecting-IP': ip } });
		expect((await fetchEntry(invalid, withoutObject())).status).toBe(400);
	}
	expect(await (await fetchEntry(upgrade(ip), withoutObject())).text()).toContain('Server capacity unavailable');
});

it('refuses at the entry Worker for 30 seconds after the object says it is full, sparing it the retries', async () => {
	resetObjectFull();
	let calls = 0;
	const full = { getByName: () => ({ fetch: async () => {
		calls += 1;
		return new Response(JSON.stringify({ error: 'Server capacity reached' }), { status: 429, headers: { 'Apron-Server-Full': '1', 'Retry-After': '200' } });
	} }) };
	const first = await fetchEntry(upgrade('198.18.9.1'), withoutObject({ DEMO: full as never }));
	expect(first.status).toBe(429);
	const second = await fetchEntry(upgrade('198.18.9.2'), withoutObject({ DEMO: full as never }));
	expect(second.status).toBe(429);
	expect(second.headers.get('Apron-Server-Full')).toBe('1');
	expect(Number(second.headers.get('Retry-After'))).toBeGreaterThanOrEqual(120);
	expect(calls).toBe(1);
	// Any other refusal from the object, such as one address's own limit, is not remembered.
	resetObjectFull();
	const perIp = { getByName: () => ({ fetch: async () => { calls += 1; return new Response('{}', { status: 429 }); } }) };
	await fetchEntry(upgrade('198.18.9.3'), withoutObject({ DEMO: perIp as never }));
	await fetchEntry(upgrade('198.18.9.4'), withoutObject({ DEMO: perIp as never }));
	expect(calls).toBe(3);
	resetObjectFull();
});

it('refuses at the entry Worker while the object says it is paused, for at most 5 minutes at a time', async () => {
	resetObjectFull();
	let calls = 0;
	const until = Date.now() + 30 * 60_000;
	const paused = { getByName: () => ({ fetch: async () => {
		calls += 1;
		return new Response('{}', { status: 503, headers: { 'Apron-Server-Paused': String(until), 'Retry-After': '1800' } });
	} }) };
	expect((await fetchEntry(upgrade('198.18.9.11'), withoutObject({ DEMO: paused as never }))).status).toBe(503);
	const second = await fetchEntry(upgrade('198.18.9.12'), withoutObject({ DEMO: paused as never }));
	expect(second.status).toBe(503);
	expect(Number(second.headers.get('Retry-After'))).toBeLessThanOrEqual(5 * 60);
	expect(await second.json()).toEqual({ error: 'Server paused: unusual traffic; try later' });
	expect(calls).toBe(1);
	resetObjectFull();
});

describe('live text reads at the entry Worker', () => {
	const id = 'BBBBBBBBBBBBBBBBBBBBBB';
	const read = (address: string, init: RequestInit = {}) => new Request(`https://demo.test/live/${id}`, { ...init, headers: { 'CF-Connecting-IP': address, ...(init.headers as Record<string, string> ?? {}) } });
	const counter = () => { const calls: string[] = []; return { calls, limit: async ({ key }: { key: string }) => { calls.push(key); return { success: true }; } }; };

	it('spend their own location share, never the connection attempts there', async () => {
		resetLiveRefusals();
		const connections = counter();
		const reads = counter();
		const demo = { getByName: () => ({ fetch: async () => new Response('text', { status: 200 }) }) };
		const response = await fetchEntry(read('198.18.20.1'), { ...env, DEMO: demo, LOCATION_ATTEMPTS: connections, LIVE_READS: reads } as never);
		expect(response.status).toBe(200);
		expect(reads.calls).toEqual(['location']);
		expect(connections.calls).toEqual([]);
	});

	it('repeat a refusal the object made for a full or finished text, without asking it or spending attempts', async () => {
		for (const [kind, status] of [['readers', 429], ['ended', 404]] as const) {
			resetLiveRefusals();
			let objectCalls = 0;
			const reads = counter();
			const demo = { getByName: () => ({ fetch: async () => {
				objectCalls += 1;
				return new Response('refused\n', { status, headers: { 'Apron-Live-Refused': kind, ...(kind === 'readers' ? { 'Retry-After': '10' } : {}) } });
			} }) };
			const bindings = { ...env, DEMO: demo, LIVE_READS: reads } as never;
			expect((await fetchEntry(read('198.18.20.2'), bindings)).status).toBe(status);
			const again = await fetchEntry(read('198.18.20.3'), bindings);
			expect(again.status).toBe(status);
			expect(again.headers.get('Apron-Live-Refused')).toBe(kind);
			if (kind === 'readers') expect(Number(again.headers.get('Retry-After'))).toBeLessThanOrEqual(10);
			expect(objectCalls).toBe(1);
			expect(reads.calls).toHaveLength(1);
			// A browser opening the url as a page is no read: only `ended` applies to it.
			await fetchEntry(read('198.18.20.4', { headers: { 'Sec-Fetch-Mode': 'navigate' } }), bindings);
			expect(objectCalls).toBe(kind === 'ended' ? 1 : 2);
		}
		resetLiveRefusals();
	});
});
