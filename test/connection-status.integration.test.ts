import { env, evictDurableObject, runInDurableObject, SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../src/budget';
import { fetchEntry } from '../src/index';
import { type Store, openStore } from '../src/store';
import { sqliteOf } from "../src/store/open";

const headers = { Origin: 'http://localhost:5173', 'CF-Connecting-IP': '198.18.7.1' };

it('exposes daily exhaustion and Retry-After to browsers without spending SQL or admitting sockets', async () => {
	const stub = env.DEMO.getByName('public-demo-v1');
	// This is the shared public object other tests use, so put its budget back.
	const original = await runInDurableObject(stub, (_instance, state) => {
		const rows = state.storage.sql.exec<{ day: string; foreground_writes: number; writes_reserved: number }>(
			'SELECT day, foreground_writes, writes_reserved FROM resource_budgets').toArray();
		state.storage.sql.exec('UPDATE resource_budgets SET foreground_writes = ?, writes_reserved = ?', DEFAULT_LIMITS.foregroundWritesPerDay, DEFAULT_LIMITS.foregroundWritesPerDay);
		return rows;
	});
	await evictDurableObject(stub);
	try {
		const before = await runInDurableObject(stub, (_instance, state) =>
			state.storage.sql.exec('SELECT * FROM resource_budgets').toArray());
		for (const path of ['/', '/ws']) {
			const response = await SELF.fetch(`https://demo.test${path}?apron_connection_status=1`, { headers });
			expect(response.status).toBe(429);
			expect(await response.json()).toEqual({ error: 'Daily server capacity reached' });
			expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
			expect(response.headers.get('Access-Control-Expose-Headers')).toBe('Retry-After, Apron-Connection-Status');
			// Marks the probe's own answer, which clients read; others they ignore.
			expect(response.headers.get('Apron-Connection-Status')).toBe('1');
			expect(response.headers.get('Cache-Control')).toBe('no-store');
			const retry = Number(response.headers.get('Retry-After'));
			expect(Math.abs(retry - (86400 - Date.now() % 86400000 / 1000))).toBeLessThan(3);
		}
		await runInDurableObject(stub, (_instance, state) => {
			expect(state.storage.sql.exec('SELECT * FROM resource_budgets').toArray()).toEqual(before);
			expect(state.getWebSockets()).toHaveLength(0);
		});
		const upgrade = await SELF.fetch('https://demo.test/ws', { headers: { ...headers, Upgrade: 'websocket' } });
		expect(upgrade.status).toBe(429);
		expect(await upgrade.json()).toEqual({ error: 'Daily server capacity reached' });
	} finally {
		await runInDurableObject(stub, (_instance, state) => {
			for (const row of original) {
				state.storage.sql.exec('UPDATE resource_budgets SET foreground_writes = ?, writes_reserved = ? WHERE day = ?',
					row.foreground_writes, row.writes_reserved, row.day);
			}
		});
		await evictDurableObject(stub);
	}
});

it('allows an advisory healthy probe without creating a connection', async () => {
	const stub = env.DEMO.getByName('healthy-connection-status');
	const response = await stub.fetch('https://demo.test/ws?apron_connection_status=1', {
		headers: { ...headers, 'X-Apron-Trusted-IP-Key': 'a'.repeat(22) }
	});
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ available: true });
	await runInDurableObject(stub, (_instance, state) => {
		expect(state.getWebSockets()).toHaveLength(0);
	});
});

it('does not keep reporting yesterday\'s exhausted budget after UTC rollover', async () => {
	await runInDurableObject(env.DEMO.getByName('status-rollover'), (_instance, state) => {
		state.storage.sql.exec('UPDATE resource_budgets SET foreground_writes = ?, writes_reserved = ?', DEFAULT_LIMITS.foregroundWritesPerDay, DEFAULT_LIMITS.foregroundWritesPerDay);
		let now = Date.now();
		const store = openStore(state, {}, () => now);
		store.lifecycle.initialize();
		const before = sqliteOf(store).storageAccounting();
		expect(() => store.admission.checkConnectionBudget()).toThrow('Server capacity reached');
		expect(sqliteOf(store).storageAccounting()).toEqual(before);
		now += 86400000;
		expect(() => store.admission.checkConnectionBudget()).not.toThrow();
		expect(sqliteOf(store).storageAccounting()).toEqual(before);
	});
});

/** A deployment that lists its own origins (ALLOWED_ORIGINS), where any other is refused; the default allows any. */
const strict = { ...env, ALLOWED_ORIGINS: 'http://localhost:5173,http://localhost:8787' } as unknown as Env;

it('keeps origin checks on the diagnostic path', async () => {
	const response = await fetchEntry(new Request('https://demo.test/ws?apron_connection_status=1', {
		headers: { ...headers, Origin: 'https://not-allowed.test' }
	}), strict);
	expect(response.status).toBe(403);
	expect(await response.json()).toEqual({ error: 'Origin not allowed' });
	expect(response.headers.get('Apron-Connection-Status')).toBe('1');
});

it('marks only the probe\'s own answers on the WebSocket URLs, not other paths or upgrades', async () => {
	const other = await SELF.fetch('https://demo.test/elsewhere?apron_connection_status=1', { headers });
	expect(other.headers.get('Apron-Connection-Status')).toBeNull();
	await other.arrayBuffer();
	const upgrade = await fetchEntry(new Request('https://demo.test/ws', { headers: { ...headers, Origin: 'https://not-allowed.test', Upgrade: 'websocket' } }), strict);
	expect(upgrade.status).toBe(403);
	expect(upgrade.headers.get('Apron-Connection-Status')).toBeNull();
	await upgrade.arrayBuffer();
});
