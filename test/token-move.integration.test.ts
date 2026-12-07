import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import type { Meter } from '../src/store';
import { TokenStore } from '../src/tokens';

const NOW = 1_800_000_000_000;
const meter: Meter = { foreground: (_cost, fn) => fn(), maintenance: (_cost, fn) => fn() };

/** Runs `fn` with a TokenStore over a fresh object's key-value storage. */
async function withTokens(fn: (tokens: TokenStore, storage: DurableObjectStorage) => Promise<void>): Promise<void> {
	await runInDurableObject(env.DEMO.getByName(`token-move-${crypto.randomUUID()}`), async (_instance, state) => {
		await fn(new TokenStore({ storage: state.storage, meter, lock: (inner) => inner() }), state.storage);
	});
}

it('moves an invite token into the place of an expired one, keeping the pointer that revokes it', async () => {
	await withTokens(async (tokens, storage) => {
		await storage.put({
			'invite-token:from': { v: 1, userId: 'ann_1' }, 'invite:ann_1': { v: 1, tokenKey: 'invite-token:from' },
			'invite-token:old': { v: 1, userId: 'bo_1', expiresMs: NOW - 1 }, 'invite:bo_1': { v: 1, tokenKey: 'invite-token:old', expiresMs: NOW - 1 },
		});
		await tokens.moveLocked('ann_1', 'bo_1', NOW);
		expect(await storage.get('invite-token:from')).toEqual({ v: 1, userId: 'bo_1' });
		expect(await storage.get('invite:bo_1')).toEqual({ v: 1, tokenKey: 'invite-token:from' });
		expect(await storage.get('invite-token:old')).toBeUndefined();
		expect(await storage.get('invite:ann_1')).toBeUndefined();
		// What revokes `bo_1`'s tokens revokes it.
		await tokens.forget(['bo_1']);
		expect(await storage.get('invite-token:from')).toBeUndefined();
	});
});

it('drops a listed device whose token is gone rather than bringing the token back', async () => {
	await withTokens(async (tokens, storage) => {
		await storage.put({
			'devices:ann_1': { v: 1, devices: [{ name: 'phone', tokenKey: 'device-token:revoked' }, { name: 'laptop', tokenKey: 'device-token:kept' }] },
			'device-token:kept': { v: 1, userId: 'ann_1', device: 'laptop', createdMs: NOW - 5 },
			'devices:bo_1': { v: 1, devices: [{ name: 'laptop', tokenKey: 'device-token:bo' }] },
			'device-token:bo': { v: 1, userId: 'bo_1', device: 'laptop', createdMs: NOW - 9 },
		});
		await tokens.moveLocked('ann_1', 'bo_1', NOW);
		expect(await storage.get('device-token:revoked')).toBeUndefined();
		expect(await storage.get('device-token:kept')).toEqual({ v: 1, userId: 'bo_1', device: 'laptop-2', createdMs: NOW - 5 });
		const listed = { v: 1, devices: [{ name: 'laptop', tokenKey: 'device-token:bo' }, { name: 'laptop-2', tokenKey: 'device-token:kept' }] };
		expect(await storage.get('devices:bo_1')).toEqual(listed);
		expect(await storage.get('devices:ann_1')).toBeUndefined();
	});
});

it('changes nothing when run again, as an owed move is finished', async () => {
	await withTokens(async (tokens, storage) => {
		await storage.put({
			'invite-token:ann': { v: 1, userId: 'ann_1' }, 'invite:ann_1': { v: 1, tokenKey: 'invite-token:ann' },
			'devices:ann_1': { v: 1, devices: [{ name: 'phone', tokenKey: 'device-token:ann' }] },
			'device-token:ann': { v: 1, userId: 'ann_1', device: 'phone', createdMs: NOW },
			'invite-token:bo': { v: 1, userId: 'bo_1' }, 'invite:bo_1': { v: 1, tokenKey: 'invite-token:bo' },
			'bot:bot_ann_1': { v: 1, tokenKey: 'bot-token:ann' }, 'bot-token:ann': { v: 1, botId: 'bot_ann_1', ownerId: 'ann_1' },
		});
		await tokens.moveLocked('ann_1', 'bo_1', NOW);
		await tokens.moveLocked('bot_ann_1', 'bot_bo_1', NOW);
		const once = Object.fromEntries(await storage.list());
		// A move cut short after its writes runs again from the start.
		await storage.put({ 'invite:ann_1': { v: 1, tokenKey: 'invite-token:ann' }, 'devices:ann_1': { v: 1, devices: [{ name: 'phone', tokenKey: 'device-token:ann' }] }, 'bot:bot_ann_1': { v: 1, tokenKey: 'bot-token:ann' } });
		await tokens.moveLocked('ann_1', 'bo_1', NOW);
		await tokens.moveLocked('bot_ann_1', 'bot_bo_1', NOW);
		expect(Object.fromEntries(await storage.list())).toEqual(once);
		// The permanent invite token joined bo's devices once, and the bot's token moved, not revoked.
		expect((once['devices:bo_1'] as { devices: unknown[] }).devices).toHaveLength(2);
		expect(once['bot-token:ann']).toEqual({ v: 1, botId: 'bot_bo_1', ownerId: 'bo_1' });
	});
});
