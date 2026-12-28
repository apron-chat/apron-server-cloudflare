import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { CALIBRATED_THREAD_LIMIT } from '../src/budget';
import { withStore } from './helpers/store';
import type { Store } from '../src/store';
import { cleanName } from '../src/content/user';

it('/rename stays within its reservation with the most membership rows a user can have', async () => {
	await runInDurableObject(env.DEMO.getByName(`rename-cost-${crypto.randomUUID()}`), (instance, state) => {
		const { store } = instance as unknown as { store: Store };
		store.accounts.register({
			userId: 'big_1', name: cleanName('Big'), userHandle: 'h', now: Date.now(), ipKey: 'ip',
			credential: { credentialId: 'c-big', userId: 'big_1', publicKey: 'AAAA', counter: 0 },
		});
		// `general` plus one row per other room and per removed room awaiting purge.
		for (let n = 0; n < 2 * CALIBRATED_THREAD_LIMIT; n++) {
			state.storage.sql.exec('INSERT INTO memberships (room_id, user_id) VALUES (?, ?)', `room_${n}`, 'big_1');
		}
		expect(store.accounts.rename({ from: 'big_1', to: 'big_2' }).rooms).toEqual(['general']);
		expect(store.ops.accountingStatus().unsafe).toBe(false);
	});
});

it('/rename and /purge reserve by the records retained, not by how old the oldest one is', async () => {
	await withStore('rename-old-log', {}, (store, clock) => {
		store.accounts.register({
			userId: 'old_1', name: cleanName('Old'), userHandle: 'h-old', now: clock.value, ipKey: 'ip',
			credential: { credentialId: 'c-old', userId: 'old_1', publicKey: 'AAAA', counter: 0 },
		});
		const post = (requestId: string) => store.messages.mutate({
			userId: 'old_1', ipKey: 'ip', requestId, method: 'message', now: clock.value,
			params: { room_id: 'general', body: { text: requestId } }, identity: { user_id: 'old_1', name: cleanName('Old') },
		});
		post('first');
		// A log id is a commit time: days apart, two records span billions of ids.
		clock.value += 6 * 86_400_000;
		post('second');
		expect(store.accounts.rename({ from: 'old_1', to: 'old_2', now: clock.value }).rooms).toEqual(['general']);
		expect(store.accounts.purge({ userIds: ['old_2'], now: clock.value }).messages).toBe(2);
		expect(store.ops.accountingStatus().unsafe).toBe(false);
	});
});

it('/purge, an admin command, is charged to the day\'s budget but not refused by it', async () => {
	await withStore('purge-unchecked', { foregroundWritesPerDay: 1_500 }, (store, clock) => {
		store.accounts.register({
			userId: 'gone_1', name: cleanName('Gone'), userHandle: 'h-gone', now: clock.value, ipKey: 'ip',
			credential: { credentialId: 'c-gone', userId: 'gone_1', publicKey: 'AAAA', counter: 0 },
		});
		store.messages.mutate({
			userId: 'gone_1', ipKey: 'ip', requestId: 'post', method: 'message', now: clock.value,
			params: { room_id: 'general', body: { text: 'bye' } }, identity: { user_id: 'gone_1', name: cleanName('Gone') },
		});
		// Its reservation alone is past the day's foreground writes.
		expect(store.accounts.purge({ userIds: ['gone_1'], now: clock.value }).messages).toBe(1);
		expect(store.ops.accountingStatus().unsafe).toBe(false);
	});
});
