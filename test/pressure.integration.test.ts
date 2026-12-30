import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { type Store, defaultStoreConfig, openStore } from '../src/store';
import { PUSH_POLICY } from '../src/budget';
import { expectRetryAfter } from './helpers/store';
import { cleanName } from '../src/content/user';

const MIB = 1024 * 1024;
const SNAPSHOT_BYTES = 8 * 1024;
const INSERT_CHUNK = 64;
const MAX_CALIBRATION_ROWS = 20_000;

type CalibrationSql = {
	databaseSize: number;
	exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): {
		one(): T;
		toArray(): T[];
	};
};

function insertCalibrationRows(
	sql: CalibrationSql,
	payload: string,
	start: number,
	end: number,
	transactionSync: (callback: () => void) => void,
): void {
	if (end < start) return;
	for (let chunkStart = start; chunkStart <= end; chunkStart += INSERT_CHUNK) {
		const chunkEnd = Math.min(end, chunkStart + INSERT_CHUNK - 1);
		// Keep each local calibration transaction bounded. This table is test
		// data only; it is deliberately outside Store's request accounting.
		transactionSync(() => {
			for (let id = chunkStart; id <= chunkEnd; id += 1) {
				sql.exec('INSERT INTO pressure_calibration (id, snapshot_json) VALUES (?, ?)', id, payload);
			}
		});
	}
}

function deleteUntilBelow(sql: CalibrationSql, target: number, rows: number): number {
	let keep = rows;
	for (let iteration = 0; iteration < 128 && sql.databaseSize > target && keep > 1; iteration += 1) {
		// Small bounded decrements keep a between-water checkpoint above low-water;
		// a single large delete can free several MiB of pages at once.
		const nextKeep = Math.max(1, Math.floor(keep * 0.98));
		sql.exec('DELETE FROM pressure_calibration WHERE id > ?', nextKeep).toArray();
		keep = nextKeep;
	}
	return keep;
}

function pressureMessage(now: number, requestId: string) {
	return {
		userId: 'pressure-user',
		ipKey: 'pressure-ip',
		requestId,
		method: 'message' as const,
		now,
		params: { room_id: 'general', body: { text: 'pressure probe', format: 'plain' } },
		identity: { user_id: 'pressure-user' },
	};
}

it('stops growth near the hard target, reuses pages without VACUUM, and resumes below low-water after restart', async () => {
	const stub = env.DEMO.getByName('storage-pressure-boundary-v1');
	// The Free plan's watermarks: the mechanism, not the plan's size, is under
	// test, and filling a larger database would take minutes.
	const config = { ...defaultStoreConfig(), storageLowWaterBytes: 80 * MIB, storageHighWaterBytes: 96 * MIB, storageHardTargetBytes: 128 * MIB };
	const result = await runInDurableObject(stub, async (_instance, state) => {
		const sql = state.storage.sql as unknown as CalibrationSql;
		const store = openStore(state, config, { now: () => Date.now() + 86_400_000 });
		store.lifecycle.initialize();
		sql.exec('CREATE TABLE pressure_calibration (id INTEGER PRIMARY KEY, snapshot_json TEXT NOT NULL)').toArray();
		const payload = 's'.repeat(SNAPSHOT_BYTES);
		const transactionSync = (callback: () => void) => state.storage.transactionSync(callback);
		const nearHardTarget = config.storageHardTargetBytes - 2 * MIB;
		let rows = 0;
		while (sql.databaseSize < nearHardTarget && rows < MAX_CALIBRATION_ROWS) {
			const nextRows = Math.min(MAX_CALIBRATION_ROWS, rows + INSERT_CHUNK);
			insertCalibrationRows(sql, payload, rows + 1, nextRows, transactionSync);
			rows = nextRows;
		}
		const nearHardSize = sql.databaseSize;
		expect(rows).toBeLessThanOrEqual(MAX_CALIBRATION_ROWS);
		expect(nearHardSize).toBeGreaterThanOrEqual(config.storageHardTargetBytes - 3 * MIB);
		expect(nearHardSize).toBeGreaterThan(config.storageHighWaterBytes);

		let pressureError: unknown;
		try {
			store.messages.commit(pressureMessage(Date.now() + 86_400_000, 'pressure-near-hard'));
		} catch (error) {
			pressureError = error;
		}
		expectRetryAfter(pressureError);

		// Delete and reinsert the same bounded rows repeatedly. The workerd
		// databaseSize contract excludes freelist pages, so reuse should keep
		// occupied bytes close to the first population without VACUUM.
		const reinsertSizes: number[] = [];
		for (let cycle = 0; cycle < 3; cycle += 1) {
			sql.exec('DELETE FROM pressure_calibration').toArray();
			insertCalibrationRows(sql, payload, 1, rows, transactionSync);
			reinsertSizes.push(sql.databaseSize);
		}
		const maxReinsertSize = Math.max(...reinsertSizes);
		const minReinsertSize = Math.min(...reinsertSizes);
		expect(maxReinsertSize - minReinsertSize).toBeLessThanOrEqual(2 * MIB);

		// Between the water marks: paused writes stay paused across a restart.
		const betweenWater = (config.storageLowWaterBytes + config.storageHighWaterBytes) / 2;
		const rowsAtHigh = deleteUntilBelow(sql, betweenWater, rows);
		const highSize = sql.databaseSize;
		expect(highSize).toBeLessThanOrEqual(betweenWater);
		expect(highSize).toBeGreaterThan(config.storageLowWaterBytes);
		return {
			nearHardSize,
			rows,
			reinsertSizes,
			rowsAtHigh,
			highSize,
		};
	});
	console.info('storage-pressure-near-hard', JSON.stringify(result));

	await evictDurableObject(stub);
	const highRestart = await runInDurableObject(stub, async (_instance, state) => {
		const sql = state.storage.sql as unknown as CalibrationSql;
		const store = openStore(state, config, { now: () => Date.now() + 86_400_000 });
		store.lifecycle.initialize();
		const highSize = sql.databaseSize;
		let error: unknown;
		try {
			store.messages.commit(pressureMessage(Date.now() + 86_400_000, 'pressure-high-restart'));
		} catch (candidate) {
			error = candidate;
		}
		expectRetryAfter(error);
		const rows = Number(sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM pressure_calibration').one().count);
		const rowsAtLow = deleteUntilBelow(sql, config.storageLowWaterBytes - 2 * MIB, rows);
		const lowSize = sql.databaseSize;
		expect(lowSize).toBeLessThan(config.storageLowWaterBytes);
		return { highSize, rows, rowsAtLow, lowSize };
	});
	console.info('storage-pressure-high-restart', JSON.stringify(highRestart));

	await evictDurableObject(stub);
	const resumed = await runInDurableObject(stub, async (_instance, state) => {
		const store = openStore(state, config, { now: () => Date.now() + 86_400_000 });
		store.lifecycle.initialize();
		const commit = store.messages.commit(pressureMessage(Date.now() + 86_400_000, 'pressure-low-resume'));
		expect(commit.result.message_id).toBeTruthy();
		return { databaseSize: store.ops.databaseSize(), status: store.ops.accountingStatus() };
	});
	console.info('storage-pressure-low-resume', JSON.stringify(resumed));
	expect(resumed.databaseSize).toBeLessThan(config.storageLowWaterBytes);
// It writes over 120 MiB of SQLite: about 2 s alone, past 5 s on a loaded machine.
}, 30_000);

it('keeps the storage-pressure latch set by a refusal inside a transaction, which rolls back', async () => {
	const stub = env.DEMO.getByName(`storage-pressure-latch-${crypto.randomUUID()}`);
	await runInDurableObject(stub, async (_instance, state) => {
		const config = defaultStoreConfig({ push: { ...PUSH_POLICY! } });
		const now = Date.now() + 86_400_000;
		const store = openStore(state, config, { now: () => now });
		store.lifecycle.initialize();
		store.accounts.register({
			userId: 'latch-user',
			name: cleanName('Latch user'),
			userHandle: 'latch-handle',
			credential: { credentialId: 'latch-credential', userId: 'latch-user', publicKey: 'latch-key', counter: 0 },
			now,
			ipKey: 'latch-ip',
		});
		const latch = () => state.storage.sql.exec<{ value: string }>("SELECT value FROM _meta WHERE key = 'storage_pressure'").toArray()[0]?.value;
		expect(latch() ?? '0').toBe('0');
		// Every size is now past the high-water mark. Registering for push
		// checks capacity inside its own transaction, which the refusal rolls back.
		const size = store.ops.databaseSize()!;
		Object.assign(store.ops.config, { storageLowWaterBytes: 1, storageHighWaterBytes: 2, storageHardTargetBytes: size + 64 * MIB });
		let error: unknown;
		try {
			store.push!.register({ userId: 'latch-user', url: 'https://push.example.net/latch', p256dh: 'p'.repeat(87), auth: 'a'.repeat(22), now });
		} catch (candidate) {
			error = candidate;
		}
		expectRetryAfter(error);
		expect(latch()).toBe('1');
		// Between the marks the latch holds: growth stays refused.
		Object.assign(store.ops.config, { storageLowWaterBytes: 1, storageHighWaterBytes: size * 2 });
		error = undefined;
		try {
			store.push!.register({ userId: 'latch-user', url: 'https://push.example.net/latch', p256dh: 'p'.repeat(87), auth: 'a'.repeat(22), now });
		} catch (candidate) {
			error = candidate;
		}
		expectRetryAfter(error);
		// Below the low-water mark it clears, and the registration goes through.
		Object.assign(store.ops.config, { storageLowWaterBytes: size * 2 });
		store.push!.register({ userId: 'latch-user', url: 'https://push.example.net/latch', p256dh: 'p'.repeat(87), auth: 'a'.repeat(22), now });
		expect(latch()).toBe('0');
	});
});
