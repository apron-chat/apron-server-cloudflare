import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, UPLOAD_POLICY } from '../src/budget';
import { loadConfig } from '../src/config';
import { attachmentTypes, fetchEntry } from '../src/index';
import { signUploadToken, verifyUploadToken } from '../src/upload-token';
import { type EmojiDraft, type Store, type StoreError, UPLOAD_WRITE_GRACE_MS, openStore } from '../src/store';
import { metricSink } from './helpers/metrics';
import { connect as open, exchange, request, until, type Frame, type Peer } from './helpers/socket';
import { errorCode, expectRetryAfter, sqliteIn, type TestClock, withStore } from './helpers/store';
import { sqliteOf } from "../src/store/open";

const MEDIA = 'https://media.test';
const UPLOADS = { ...UPLOAD_POLICY!, mediaOrigin: MEDIA };
const stub = () => env.DEMO.getByName('public-demo-v1');
const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

/** A PNG header of the given size: all the sniffer reads. */
function png(width = 1, height = 1, bytes = 64): Uint8Array {
	const data = new Uint8Array(bytes);
	data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
	new DataView(data.buffer).setUint32(16, width);
	new DataView(data.buffer).setUint32(20, height);
	return data;
}

/** A WebM header as MediaRecorder writes it: EBML with DocType "webm". */
function webm(bytes = 64): Uint8Array {
	const data = new Uint8Array(bytes);
	data.set([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, ...new TextEncoder().encode('webm')]);
	return data;
}

function register(store: Store, clock: TestClock, userId: string): void {
	store.accounts.register({
		userId, name: `Name of ${userId}`, userHandle: `handle-${userId}`, now: clock.value, ipKey: `ip-${userId}`,
		credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
	});
}

function post(store: Store, clock: TestClock, userId: string, params: Record<string, unknown>) {
	return store.messages.commit({ userId, ipKey: `ip-${userId}`, method: 'message', now: clock.value, params, identity: { user_id: userId, name: `Name of ${userId}` } });
}

type Write = { key: string; max_bytes: number; expires_ms: number };
const writeOf = (result: Record<string, unknown>, index = 0) => (result.embeds as Array<{ embed_id: string; write: Write }>)[index];

describe('store uploads', () => {
	it('answers a retried post with the current state: the write grant only while the write is still open (§1.2)', async () => {
		await withStore('uploads-retry', { uploads: UPLOADS }, (store, clock) => {
			register(store, clock, 'rita');
			const params = { body: { text: 'retried', embeds: [{ kind: 'upload', title: 'dot.png' }] } };
			const send = () => store.messages.commit({ userId: 'rita', ipKey: 'ip-rita', requestId: 'retry-1', method: 'message', now: clock.value, params, identity: { user_id: 'rita', name: 'Name of rita' } });
			const first = send();
			const write = writeOf(first.result);
			// Before the write, a retry gets the same grant, and nothing is executed again.
			const early = send();
			expect(early.deduplicated).toBe(true);
			expect(early.broadcasts).toEqual([]);
			expect(early.result).toEqual(first.result);
			expect(store.uploads!.claim(write.write.key, clock.value)).toBe(true);
			store.uploads!.finish({ key: write.write.key, ok: true, bytes: 64, contentType: 'image/png' }, clock.value);
			// Once the write is done, the retry names the message and embed, without a grant.
			const late = send();
			expect(late.deduplicated).toBe(true);
			expect(late.result).toEqual({ message_id: first.result.message_id, embeds: [{ embed_id: write.embed_id, kind: 'upload' }] });
		});
	});

	it('gives every embed an id, starts pending uploads, and keeps what the server owns on a save', async () => {
		await withStore('uploads-identity', { uploads: UPLOADS }, (store, clock) => {
			register(store, clock, 'alice');
			const created = post(store, clock, 'alice', { body: { text: 'look', embeds: [{ kind: 'link', url: 'https://example.com' }, { kind: 'upload', title: 'dot.png', url: 'https://evil.example/x', og: { image: { url: 'https://evil.example/x' } } }] } });
			const embeds = created.message!.body!.embeds as Array<Record<string, unknown>>;
			expect(embeds.map((embed) => embed.embed_id)).toEqual([expect.stringMatching(/^embed_/), expect.stringMatching(/^embed_/)]);
			// A new upload keeps only its title until the write finishes (§4.8.4).
			expect(embeds[1]).toEqual({ embed_id: embeds[1].embed_id, kind: 'upload', title: 'dot.png' });
			const write = writeOf(created.result);
			expect(write.embed_id).toBe(embeds[1].embed_id);
			expect(write.write).toMatchObject({ key: expect.stringMatching(/^f\/[A-Za-z0-9_-]{22}$/), max_bytes: UPLOADS.maxFileBytes });
			expect(created.uploads).toHaveLength(1);

			// The write finishes: a server snapshot completes the embed.
			expect(store.uploads!.claim(write.write.key, clock.value)).toBe(true);
			expect(store.uploads!.claim(write.write.key, clock.value)).toBe(false);
			const finished = store.uploads!.finish({ key: write.write.key, ok: true, bytes: 64, contentType: 'image/png', width: 1, height: 1 }, clock.value);
			expect(finished.accepted).toBe(true);
			const completed = (finished.broadcasts[0].params.body as { embeds: Array<Record<string, unknown>> }).embeds[1];
			const url = `${MEDIA}/${write.write.key}`;
			expect(completed).toEqual({ embed_id: embeds[1].embed_id, kind: 'upload', title: 'dot.png', url, og: { title: 'dot.png', image: { url, type: 'image/png', width: 1, height: 1 } } });
			expect(store.uploads!.finish({ key: write.write.key, ok: true, bytes: 64, contentType: 'image/png' }, clock.value).accepted).toBe(false);

			// A save sends embeds back by id; the server restores the upload's url and og.
			clock.value += 1_000;
			const messageId = created.result.message_id as string;
			const saved = post(store, clock, 'alice', { message_id: messageId, body: { text: 'look again', embeds: [{ embed_id: embeds[1].embed_id, kind: 'upload', url: 'https://evil.example/y', title: 'renamed.png' }] } });
			expect((saved.message!.body!.embeds as unknown[])[0]).toEqual({ ...completed, title: 'renamed.png' });
			// The link embed was left out and is gone; an unknown id is refused.
			expect(errorCode(() => post(store, clock, 'alice', { message_id: messageId, body: { text: 'x', embeds: [{ embed_id: 'embed_nope', kind: 'link' }] } }))).toBe('invalid_params');
			// Leaving the upload out removes it, and its object is the caller's to delete.
			const removed = post(store, clock, 'alice', { message_id: messageId, body: { text: 'no image' } });
			expect(removed.deletedUploads).toEqual([write.write.key]);
			// Guests cannot upload.
			expect(errorCode(() => post(store, clock, 'guest_1', { body: { embeds: [{ kind: 'upload' }] } }))).toBe('denied');
		});
	});

	it('completes a voice clip with og.audio, and keeps audio off avatars', async () => {
		await withStore('uploads-audio', { uploads: UPLOADS }, (store, clock) => {
			register(store, clock, 'vera');
			const created = post(store, clock, 'vera', { body: { embeds: [{ kind: 'upload', title: 'voice-message.webm' }] } });
			const write = writeOf(created.result);
			expect(store.uploads!.claim(write.write.key, clock.value)).toBe(true);
			const finished = store.uploads!.finish({ key: write.write.key, ok: true, bytes: 64, contentType: 'audio/webm' }, clock.value);
			expect(finished.accepted).toBe(true);
			const url = `${MEDIA}/${write.write.key}`;
			expect((finished.broadcasts[0].params.body as { embeds: unknown[] }).embeds[0]).toEqual({ embed_id: write.embed_id, kind: 'upload', title: 'voice-message.webm', url, og: { title: 'voice-message.webm', audio: { url, type: 'audio/webm' } } });

			const avatar = store.uploads!.startAvatar({ userId: 'vera', now: clock.value });
			expect(store.uploads!.claim(avatar.key, clock.value)).toBe(true);
			const refused = store.uploads!.finish({ key: avatar.key, ok: true, bytes: 64, contentType: 'audio/webm' }, clock.value);
			expect(refused).toMatchObject({ accepted: false, deletedUploads: [avatar.key] });
		});
	});

	it('fails a write that never comes, a failed one, and one whose embed is gone', async () => {
		await withStore('uploads-expiry', { uploads: UPLOADS }, (store, clock) => {
			register(store, clock, 'bob');
			const withText = post(store, clock, 'bob', { body: { text: 'caption', embeds: [{ kind: 'upload' }] } });
			const alone = post(store, clock, 'bob', { body: { embeds: [{ kind: 'upload' }] } });
			// A failed write publishes the message without the embed (§4.8.3).
			const failedKey = writeOf(withText.result).write.key;
			expect(store.uploads!.claim(failedKey, clock.value)).toBe(true);
			const failed = store.uploads!.finish({ key: failedKey, ok: false }, clock.value);
			expect(failed.accepted).toBe(false);
			expect(failed.deletedUploads).toEqual([failedKey]);
			expect(failed.broadcasts[0].params).toMatchObject({ message_id: withText.result.message_id, body: { text: 'caption', embeds: [] } });
			// Past its window and grace, a write never started is failed by the sweep;
			// a message left with nothing is a tombstone.
			expect(store.uploads!.expirePending(clock.value)).toMatchObject({ broadcasts: [], next: writeOf(alone.result).write.expires_ms + UPLOAD_WRITE_GRACE_MS });
			// An alarm after a wake reads the same deadline from storage.
			expect(store.uploads!.nextDeadline(clock.value)).toBe(writeOf(alone.result).write.expires_ms + UPLOAD_WRITE_GRACE_MS);
			clock.value += UPLOADS.writeWindowSeconds * 1_000 + UPLOAD_WRITE_GRACE_MS + 1;
			expect(store.uploads!.claim(writeOf(alone.result).write.key, clock.value)).toBe(false);
			const expired = store.uploads!.expirePending(clock.value);
			expect(expired.broadcasts).toHaveLength(1);
			expect(expired.broadcasts[0].params).toMatchObject({ message_id: alone.result.message_id, deleted: true });
			expect(expired.broadcasts[0].params.body).toBeUndefined();
			expect(expired.next).toBeUndefined();
			expect(store.uploads!.nextDeadline(clock.value)).toBeUndefined();
			// A message deleted while its write was in flight does not take the object.
			clock.value += 1_000;
			const deleted = post(store, clock, 'bob', { body: { text: 'soon gone', embeds: [{ kind: 'upload' }] } });
			const key = writeOf(deleted.result).write.key;
			expect(store.uploads!.claim(key, clock.value)).toBe(true);
			expect(post(store, clock, 'bob', { message_id: deleted.result.message_id, deleted: true }).deletedUploads).toEqual([key]);
			expect(store.uploads!.finish({ key, ok: true, bytes: 10, contentType: 'image/png' }, clock.value).accepted).toBe(false);
		});
	});

	it('charges daily upload counts and the stored-bytes cap', async () => {
		await withStore('uploads-quota', { uploads: { ...UPLOADS, uploadsPerUserDay: 2, uploadsPerDay: 3, storedBytesCap: 4 * UPLOADS.maxFileBytes + UPLOADS.maxAvatarBytes } }, (store, clock) => {
			register(store, clock, 'carol');
			register(store, clock, 'dave');
			register(store, clock, 'erin');
			const keys = (result: Record<string, unknown>) => [0, 1].map((index) => writeOf(result, index).write.key);
			const carols = keys(post(store, clock, 'carol', { body: { embeds: [{ kind: 'upload' }, { kind: 'upload' }] } }).result);
			let error: unknown;
			try { post(store, clock, 'carol', { body: { embeds: [{ kind: 'upload' }] } }); } catch (caught) { error = caught; }
			expectRetryAfter(error);
			expect((error as Error).message).toBe('Daily upload limit reached');
			// Its category for clients (`ext:limits`): only requests with uploads are held back.
			expect(error.data).toEqual({ ext: { limits: 'upload' } });
			// The server's count is charged by writes claimed, not uploads started:
			// Carol's two and Dave's two started, none written, leave it open.
			const daves = keys(post(store, clock, 'dave', { body: { embeds: [{ kind: 'upload' }, { kind: 'upload' }] } }).result);
			for (const key of [...carols, daves[0]]) expect(store.uploads!.claim(key, clock.value)).toBe(true);
			// Three claimed: Dave's other write is refused until the reset, and no upload starts.
			expect(store.uploads!.claim(daves[1], clock.value)).toBe('closed');
			try { post(store, clock, 'erin', { body: { embeds: [{ kind: 'upload' }] } }); } catch (caught) { error = caught; }
			expect((error as Error).message).toBe('Daily upload limit reached for the server');
			expect((error as StoreError).data).toEqual({ ext: { limits: 'upload' } });
			// A new day resets the counts, but the bytes still held count against the cap.
			clock.value += 86_400_000;
			try { post(store, clock, 'dave', { body: { embeds: [{ kind: 'upload' }] } }); } catch (caught) { error = caught; }
			expect((error as Error).message).toBe('Upload storage is full');
			expect((error as StoreError).data).toEqual({ ext: { limits: 'upload' } });
			store.uploads!.startAvatar({ userId: 'dave', now: clock.value });
		});
	});

	it('refuses new uploads while an admin has turned them off', async () => {
		await withStore('uploads-off', { uploads: UPLOADS }, (store, clock) => {
			register(store, clock, 'frank');
			expect(store.server.toggle('uploads', clock.value)).toBeUndefined();
			store.server.setToggle('uploads', false, clock.value);
			expect(store.server.toggle('uploads', clock.value)).toBe(false);
			expect(errorCode(() => post(store, clock, 'frank', { body: { embeds: [{ kind: 'upload' }] } }))).toBe('denied');
			expect(errorCode(() => store.uploads!.startAvatar({ userId: 'frank', now: clock.value }))).toBe('denied');
			// Other embeds still post.
			post(store, clock, 'frank', { body: { embeds: [{ kind: 'link', url: 'https://example.com' }] } });
			store.server.setToggle('uploads', undefined, clock.value);
			expect(store.server.toggle('uploads', clock.value)).toBeUndefined();
			post(store, clock, 'frank', { body: { embeds: [{ kind: 'upload' }] } });
		});
	});

	it('keeps a written file as long as the current fileRetentionSeconds, though it was uploaded under a shorter one', async () => {
		await withStore('uploads-retention-raised', { uploads: UPLOADS }, (store, clock, state) => {
			register(store, clock, 'olga');
			const upload = (text: string) => {
				const result = post(store, clock, 'olga', { body: { text, embeds: [{ kind: 'upload', title: 'dot.png' }] } }).result;
				return { key: writeOf(result).write.key, messageId: result.message_id as string };
			};
			const write = (key: string) => {
				expect(store.uploads!.claim(key, clock.value)).toBe(true);
				store.uploads!.finish({ key, ok: true, bytes: 64, contentType: 'image/png' }, clock.value);
			};
			const written = upload('written').key;
			write(written);
			const unwritten = upload('never written').key;
			// A written file whose message retention cleanup already removed (it does not release uploads).
			const orphan = upload('message gone');
			write(orphan.key);
			state.storage.sql.exec('DELETE FROM message_state WHERE message_id = ?', orphan.messageId);
			// All as a week-long retention would have left them.
			const week = 7 * 86_400_000;
			state.storage.sql.exec('UPDATE uploads SET expires_ms = created_ms + ?', week);
			clock.value += week + UPLOADS.lifecycleLagSeconds * 1_000 + 1;
			// The written file is kept on, to its expiry under the current setting; the unwritten one and the orphan go.
			const swept = store.uploads!.cleanup(clock.value);
			expect(swept.count).toBe(3);
			expect([...swept.deleted].sort()).toEqual([unwritten, orphan.key].sort());
			const expires = (key: string) => state.storage.sql.exec<{ expires_ms: number }>('SELECT expires_ms FROM uploads WHERE upload_key = ?', key).toArray()[0]?.expires_ms;
			const created = state.storage.sql.exec<{ created_ms: number }>('SELECT created_ms FROM uploads WHERE upload_key = ?', written).one().created_ms;
			expect(expires(written)).toBe(created + UPLOADS.fileRetentionSeconds * 1_000);
			expect(store.uploads!.cleanup(clock.value)).toEqual({ count: 0, deleted: [] });
			// Past that expiry and the lifecycle lag, it goes as usual.
			clock.value = created + (UPLOADS.fileRetentionSeconds + UPLOADS.lifecycleLagSeconds) * 1_000 + 1;
			expect(store.uploads!.cleanup(clock.value)).toEqual({ count: 1, deleted: [written] });
			expect(expires(written)).toBeUndefined();
		});
	});

	it('keeps an avatar past its owner\'s last sign-in for at least as long as history surely keeps what they posted', async () => {
		// History is kept by count, so this bounds only what an age ceiling
		// keeps: a sign-in anywhere in it, and the day cleanup may lag,
		// refreshes the avatar.
		const kept = DEFAULT_LIMITS.historyMaxAgeSeconds + DEFAULT_LIMITS.cleanupIntervalSeconds;
		expect(UPLOADS.avatarRefreshSeconds).toBeGreaterThanOrEqual(kept);
		expect(UPLOADS.avatarRetentionSeconds).toBeGreaterThan(UPLOADS.avatarRefreshSeconds);
		await withStore('uploads-avatar-active', { uploads: UPLOADS }, (store, clock) => {
			register(store, clock, 'ivy');
			const upload = store.uploads!.startAvatar({ userId: 'ivy', now: clock.value });
			store.uploads!.claim(upload.key, clock.value);
			store.uploads!.finish({ key: upload.key, ok: true, bytes: 100, contentType: 'image/webp' }, clock.value);
			// A sign-in with no more than the message retention and cleanup's day left refreshes it.
			clock.value += (UPLOADS.avatarRetentionSeconds - kept) * 1_000 + 1;
			expect(store.uploads!.avatarRefreshDue('ivy', clock.value)).toBe(upload.key);
			store.uploads!.renewAvatar({ userId: 'ivy', key: upload.key, now: clock.value });
			const signedIn = clock.value;
			// Nobody signs in again: it is still shown as long as anything posted then is kept.
			clock.value = signedIn + kept * 1_000;
			expect(store.accounts.get('ivy')!.avatar).toBe(`${MEDIA}/${upload.key}`);
			// And gone once its owner has stayed away the whole avatar retention.
			clock.value = signedIn + UPLOADS.avatarRetentionSeconds * 1_000;
			expect(store.accounts.get('ivy')!.avatar).toBeUndefined();
		});
	});

	it('sets, replaces, refreshes, clears, and expires avatars, shown in identities and member lists', async () => {
		await withStore('uploads-avatar', { uploads: UPLOADS }, (store, clock) => {
			register(store, clock, 'erin');
			const setAvatar = () => {
				const upload = store.uploads!.startAvatar({ userId: 'erin', now: clock.value });
				expect(upload.key).toMatch(/^a\//);
				expect(upload.maxBytes).toBe(UPLOADS.maxAvatarBytes);
				store.uploads!.claim(upload.key, clock.value);
				return { upload, finished: store.uploads!.finish({ key: upload.key, ok: true, bytes: 100, contentType: 'image/webp' }, clock.value) };
			};
			const first = setAvatar();
			expect(first.finished).toMatchObject({ accepted: true, broadcasts: [], avatar: { userId: 'erin', url: `${MEDIA}/${first.upload.key}` }, deletedUploads: [] });
			expect(store.accounts.get('erin')!.avatar).toBe(`${MEDIA}/${first.upload.key}`);
			expect(store.rooms.members(['general'], 10, clock.value).get('general')).toContainEqual({ user_id: 'erin', name: 'Name of erin', avatar: `${MEDIA}/${first.upload.key}`, roles: [] });
			// A new avatar replaces the old one, whose object goes.
			const second = setAvatar();
			expect(second.finished.deletedUploads).toEqual([first.upload.key]);
			// Not due for a refresh until avatarRefreshSeconds before it expires.
			expect(store.uploads!.avatarRefreshDue('erin', clock.value)).toBeNull();
			clock.value += (UPLOADS.avatarRetentionSeconds - UPLOADS.avatarRefreshSeconds) * 1_000 + 1;
			expect(store.uploads!.avatarRefreshDue('erin', clock.value)).toBe(second.upload.key);
			store.uploads!.renewAvatar({ userId: 'erin', key: second.upload.key, now: clock.value });
			expect(store.uploads!.avatarRefreshDue('erin', clock.value)).toBeNull();
			// Past its expiry it is no longer shown, and past the lifecycle lag cleanup forgets it.
			clock.value += UPLOADS.avatarRetentionSeconds * 1_000 + 1;
			expect(store.accounts.get('erin')!.avatar).toBeUndefined();
			expect(store.uploads!.avatarRefreshDue('erin', clock.value)).toBeNull();
			clock.value += UPLOADS.lifecycleLagSeconds * 1_000;
			// Its key comes back for the caller to delete from R2.
			expect(store.uploads!.cleanup(clock.value)).toEqual({ count: 1, deleted: [second.upload.key] });
			// Clearing removes a live one.
			setAvatar();
			expect(store.uploads!.clearAvatar({ userId: 'erin', now: clock.value }).changed).toBe(true);
			expect(store.uploads!.clearAvatar({ userId: 'erin', now: clock.value })).toEqual({ changed: false, deletedUploads: [] });
			// A new user_id is a user clients keep nothing for: /rename gets every
			// profile field to announce (§3.3), the live avatar included.
			const third = setAvatar();
			expect(store.accounts.rename({ from: 'erin', to: 'erin_2', now: clock.value })).toMatchObject({
				name: 'Name of erin', avatar: `${MEDIA}/${third.upload.key}`, roles: [],
			});
		});
	});

	it('keeps custom emoji in one catalog row as published, never expiring, and the server\'s rather than the uploader\'s (ext:emoji)', async () => {
		const config = { uploads: { ...UPLOADS, maxEmoji: 2 } };
		await withStore('uploads-emoji', config, (store, clock, state) => {
			register(store, clock, 'ada');
			const add = (key: string, side = 1) => {
				const upload = store.uploads!.startEmoji({ userId: 'ada', key, now: clock.value });
				expect(upload).toMatchObject({ key: expect.stringMatching(/^e\/[A-Za-z0-9_-]{22}$/), maxBytes: UPLOADS.maxEmojiBytes });
				expect(store.uploads!.claim(upload.key, clock.value)).toBe(true);
				const draft = store.server.emojiDraft({ add: { key: upload.key, ok: true, bytes: 64, contentType: 'image/png', width: side, height: side } }, clock.value)!;
				const committed = store.server.commitEmoji(draft, clock.value);
				expect(committed.applied).toBe(true);
				return { upload, draft, committed };
			};
			const stored = () => state.storage.sql.exec<{ value: string }>("SELECT value FROM _meta WHERE key = 'emoji_catalog'").toArray()[0]?.value;
			expect(store.server.emojiCatalog(clock.value)).toBeNull();
			const a = add(':a:');
			expect(store.server.emojiCatalog(clock.value)).toEqual({ url: `${MEDIA}/${a.draft.key}`, keys: new Set([':a:']) });
			expect(a.draft.key).toMatch(/^e\/c\/[0-9a-f]{64}\.json$/);
			expect(stored()).toBe(a.draft.json);
			expect(JSON.parse(stored()!)).toEqual({ ':a:': { url: `${MEDIA}/${a.upload.key}`, width: 1, height: 1 } });
			const b = add(':b:');
			expect(b.committed.deletedUploads).toEqual([]);
			// At the cap a new key is denied; a known one may still be replaced,
			// releasing the catalog two back. Its old image stays with the
			// previous catalog, which refers to it.
			expect(errorCode(() => store.uploads!.startEmoji({ userId: 'ada', key: ':c:', now: clock.value }))).toBe('denied');
			const replaced = add(':a:', 2);
			expect(replaced.committed.deletedUploads).toEqual([a.draft.key]);
			expect(JSON.parse(stored()!)).toEqual({ ':a:': { url: `${MEDIA}/${replaced.upload.key}`, width: 2, height: 2 }, ':b:': { url: `${MEDIA}/${b.upload.key}`, width: 1, height: 1 } });
			// A draft made from a catalog that changed since does not apply.
			const stale = store.server.emojiDraft({ remove: ':b:' }, clock.value)!;
			expect(store.server.commitEmoji(store.server.emojiDraft({ remove: ':a:' }, clock.value)!, clock.value)).toEqual({ applied: true, deletedUploads: [a.upload.key, b.draft.key] });
			expect(store.server.commitEmoji(stale, clock.value)).toEqual({ applied: false, deletedUploads: [] });
			expect(store.server.emojiDraft({ remove: ':a:' }, clock.value)).toBeNull();
			// Emoji never expire, and purging the admin who added them leaves them.
			clock.value += 400 * 86_400_000;
			store.uploads!.cleanup(clock.value);
			expect(store.accounts.purge({ userIds: ['ada'], now: clock.value }).deletedUploads).toEqual([]);
			expect(store.server.emojiCatalog(clock.value)?.keys).toEqual(new Set([':b:']));
			// After a wake, the catalog is read again from its row.
			const woken = openStore(state, config, clock.clock);
			woken.lifecycle.initialize();
			expect(woken.server.emojiCatalog(clock.value)).toEqual(store.server.emojiCatalog(clock.value));
		});
	});

	it('keeps the server\'s title, description and avatar in _meta, the avatar the server\'s, never expiring and counted as stored (/server)', async () => {
		await withStore('uploads-server', { uploads: UPLOADS }, (store, clock, state) => {
			register(store, clock, 'ada');
			const sql = state.storage.sql;
			const storedBytes = () => Number(sql.exec<{ value: string }>("SELECT value FROM _meta WHERE key = 'upload_bytes'").toArray()[0]?.value ?? 0);
			const meta = () => Object.fromEntries(sql.exec<{ key: string; value: string }>("SELECT key, value FROM _meta WHERE key LIKE 'server:%'").toArray().map((row) => [row.key, row.value]));
			expect(store.server.metadata(clock.value)).toEqual({});
			store.server.setText('title', 'Chat Club', clock.value);
			store.server.setText('description', 'Talk about *clubs*.', clock.value);
			expect(store.server.metadata(clock.value)).toEqual({ title: 'Chat Club', description: 'Talk about *clubs*.' });
			store.server.setText('description', undefined, clock.value);
			expect(meta()).toEqual({ 'server:title': 'Chat Club' });

			// An avatar is an avatar in size, kept under e/ as the server's.
			const start = () => {
				const upload = store.server.startAvatarUpload({ userId: 'ada', now: clock.value });
				expect(upload).toMatchObject({ key: expect.stringMatching(/^e\/[A-Za-z0-9_-]{22}$/), maxBytes: UPLOADS.maxAvatarBytes });
				expect(store.uploads!.claim(upload.key, clock.value)).toBe(true);
				return upload;
			};
			const first = start();
			expect(storedBytes()).toBe(UPLOADS.maxAvatarBytes);
			// It is no custom emoji, and only an image becomes the avatar.
			expect(store.server.emojiDraft({ add: { key: first.key, ok: true, bytes: 64, contentType: 'image/png' } }, clock.value)).toBeNull();
			const finished = store.uploads!.finish({ key: first.key, ok: true, bytes: 64, contentType: 'image/png' }, clock.value);
			expect(finished).toEqual({ accepted: true, broadcasts: [], serverAvatar: `${MEDIA}/${first.key}`, deletedUploads: [] });
			expect(storedBytes()).toBe(64);
			expect(sql.exec<{ owner_id: string; expires_ms: number }>('SELECT owner_id, expires_ms FROM uploads WHERE upload_key = ?', first.key).one()).toEqual({ owner_id: '~server', expires_ms: Number.MAX_SAFE_INTEGER });
			const audio = start();
			expect(store.uploads!.finish({ key: audio.key, ok: true, bytes: 64, contentType: 'audio/webm' }, clock.value)).toMatchObject({ accepted: false, deletedUploads: [audio.key] });
			// A new one replaces the old, whose object goes at once.
			const second = start();
			expect(store.uploads!.finish({ key: second.key, ok: true, bytes: 32, contentType: 'image/png' }, clock.value)).toEqual({ accepted: true, broadcasts: [], serverAvatar: `${MEDIA}/${second.key}`, deletedUploads: [first.key] });
			expect(storedBytes()).toBe(32);

			// It never expires, and renaming or purging the admin who set it leaves it.
			clock.value += 400 * 86_400_000;
			store.uploads!.cleanup(clock.value);
			store.accounts.rename({ from: 'ada', to: 'ada_2', now: clock.value });
			expect(store.accounts.purge({ userIds: ['ada_2'], now: clock.value }).deletedUploads).toEqual([]);
			expect(store.server.metadata(clock.value)).toEqual({ title: 'Chat Club', avatar: `${MEDIA}/${second.key}` });
			expect(storedBytes()).toBe(32);

			// After a wake, the values are read again from their rows.
			const woken = openStore(state, { uploads: UPLOADS }, clock.clock);
			woken.lifecycle.initialize();
			expect(woken.server.metadata(clock.value)).toEqual({ title: 'Chat Club', avatar: `${MEDIA}/${second.key}` });
			// Clearing the avatar releases its image.
			expect(woken.server.clearAvatar(clock.value)).toEqual({ changed: true, deletedUploads: [second.key] });
			expect(woken.server.clearAvatar(clock.value)).toEqual({ changed: false, deletedUploads: [] });
			expect(storedBytes()).toBe(0);
			expect(meta()).toEqual({ 'server:title': 'Chat Club' });
		});
	});

	it('keeps a replaced or removed emoji image with the previous catalog, and releases both at the next change (ext:emoji)', async () => {
		const config = { uploads: { ...UPLOADS, maxEmoji: 4 } };
		await withStore('uploads-emoji-superseded', config, (store, clock, state) => {
			register(store, clock, 'ada');
			const add = (key: string, bytes: number) => {
				const upload = store.uploads!.startEmoji({ userId: 'ada', key, now: clock.value });
				expect(store.uploads!.claim(upload.key, clock.value)).toBe(true);
				return commit(store.server.emojiDraft({ add: { key: upload.key, ok: true, bytes, contentType: 'image/png' } }, clock.value)!, upload.key);
			};
			const remove = (key: string) => commit(store.server.emojiDraft({ remove: key }, clock.value)!);
			const commit = (draft: EmojiDraft, image?: string) => {
				const committed = store.server.commitEmoji(draft, clock.value);
				expect(committed.applied).toBe(true);
				// The stored-bytes count is always the sum of the rows kept.
				expect(storedBytes()).toBe(rowBytes());
				return { image, catalog: draft.key, deleted: committed.deletedUploads };
			};
			const sql = <T extends Record<string, SqlStorageValue>>(query: string) => state.storage.sql.exec<T>(query).toArray();
			const storedBytes = () => Number(sql<{ value: string }>("SELECT value FROM _meta WHERE key = 'upload_bytes'")[0]?.value ?? 0);
			const rowBytes = () => sql<{ total: number | null }>('SELECT SUM(bytes) AS total FROM uploads')[0].total ?? 0;
			const states = () => Object.fromEntries(sql<{ upload_key: string; state: string }>('SELECT upload_key, state FROM uploads').map((row) => [row.upload_key, row.state]));
			const previous = () => sql<{ value: string }>("SELECT value FROM _meta WHERE key = 'emoji_catalog_previous'")[0]?.value;

			const x = add(':x:', 64);
			const y = add(':y:', 100);
			expect(y.deleted).toEqual([]);
			expect(storedBytes()).toBe(164);
			// Removing the key just added returns the catalog to the one before:
			// that catalog is current again, so nothing goes, and :y:'s image
			// stays, with its bytes, while the previous catalog refers to it.
			const back = remove(':y:');
			expect(back.catalog).toBe(x.catalog);
			expect(back.deleted).toEqual([]);
			expect(previous()).toBe(y.catalog);
			expect(states()).toEqual({ [x.image!]: 'done', [y.image!]: 'superseded' });
			expect(storedBytes()).toBe(164);
			// The next change releases that catalog and the image only it had.
			const empty = remove(':x:');
			expect(empty.catalog).toBeNull();
			expect(empty.deleted).toEqual([y.image, y.catalog]);
			expect(previous()).toBe(x.catalog);
			expect(states()).toEqual({ [x.image!]: 'superseded' });
			expect(storedBytes()).toBe(64);
			const z = add(':z:', 10);
			expect(z.deleted).toEqual([x.image, x.catalog]);
			expect(previous()).toBeUndefined();
			expect(states()).toEqual({ [z.image!]: 'done' });
			// Replacing twice: each image goes one change after it was replaced.
			const z2 = add(':z:', 20);
			expect(z2.deleted).toEqual([]);
			expect(states()).toEqual({ [z.image!]: 'superseded', [z2.image!]: 'done' });
			expect(storedBytes()).toBe(30);
			const z3 = add(':z:', 30);
			expect(z3.deleted).toEqual([z.image, z.catalog]);
			expect(states()).toEqual({ [z2.image!]: 'superseded', [z3.image!]: 'done' });
			expect(storedBytes()).toBe(50);
			// A superseded image counts against the stored-bytes cap, and not
			// against maxEmoji; it is the server's, so purges and expiry leave it.
			clock.value += 400 * 86_400_000;
			store.uploads!.cleanup(clock.value);
			expect(store.accounts.purge({ userIds: ['ada'], now: clock.value }).deletedUploads).toEqual([]);
			expect(states()).toEqual({ [z2.image!]: 'superseded', [z3.image!]: 'done' });
			// It survives a wake, and the next change after it releases it.
			const woken = openStore(state, config, clock.clock);
			woken.lifecycle.initialize();
			const committed = woken.server.commitEmoji(woken.server.emojiDraft({ remove: ':z:' }, clock.value)!, clock.value);
			expect(committed).toEqual({ applied: true, deletedUploads: [z2.image, z2.catalog] });
			expect(states()).toEqual({ [z3.image!]: 'superseded' });
			expect(storedBytes()).toBe(rowBytes());
		});
	});

	it('purges users and everything they left, rewriting records they share with others', async () => {
		await withStore('uploads-purge', { uploads: UPLOADS }, (store, clock, state) => {
			register(store, clock, 'mallory');
			register(store, clock, 'trent');
			const theirs = post(store, clock, 'mallory', { body: { text: 'spam', embeds: [{ kind: 'upload' }] } });
			const edited = theirs.result.message_id as string;
			post(store, clock, 'mallory', { message_id: edited, body: { text: 'more spam', embeds: [{ embed_id: (theirs.message!.body!.embeds as Array<{ embed_id: string }>)[0].embed_id, kind: 'upload' }] } });
			const kept = post(store, clock, 'trent', { body: { text: 'hello' } });
			const react = (userId: string, messageId: string) => store.messages.commit({ userId, ipKey: `ip-${userId}`, method: 'reactions', now: clock.value, params: { message_id: messageId, emojis: ['👍'] }, identity: { user_id: userId } });
			react('mallory', kept.result.message_id as string);
			react('trent', kept.result.message_id as string);
			react('trent', edited);
			// A move re-logs every reaction set on the message in one record.
			const thread = store.messages.commit({ userId: 'trent', ipKey: 'ip-trent', method: 'room_set', now: clock.value, params: { parent_room_id: 'general', title: 'T' }, identity: { user_id: 'trent' } });
			post(store, clock, 'trent', { message_id: kept.result.message_id, room_id: thread.room!.room_id, body: { text: 'hello' } });
			store.accounts.setRole({ userId: 'mallory', role: 'admin', on: true, now: clock.value });
			const before = sqliteOf(store).countIdentities();

			const purged = store.accounts.purge({ userIds: ['mallory', 'bot_mallory'], now: clock.value });
			expect(purged).toEqual({ messages: 1, reactions: 1, deletedUploads: [writeOf(theirs.result).write.key], orphanedBots: [] });
			expect(store.accounts.get('mallory')).toBeNull();
			expect(sqliteOf(store).countIdentities()).toBe(before - 1);
			const sql = state.storage.sql;
			const records = sql.exec<{ kind: string; record_json: string }>('SELECT kind, record_json FROM records').toArray();
			expect(records.some((row) => row.record_json.includes('mallory'))).toBe(false);
			// trent's message and reaction sets stay, the move's record without mallory's set.
			const moved = records.filter((row) => row.kind === 'reactions').map((row) => JSON.parse(row.record_json)).find((record) => record.reactions.length > 0 && record.room_id === thread.room!.room_id);
			expect(moved.reactions.map((set: { from: { user_id: string } }) => set.from.user_id)).toEqual(['trent']);
			expect(sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM message_state WHERE author_id = 'trent'").one().count).toBe(1);
			expect(sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM reaction_state').one().count).toBe(1);
			expect(sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM uploads').one().count).toBe(0);
			expect(sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM memberships WHERE user_id = 'mallory'").one().count).toBe(0);
		});
	});

	it('rewrites what a renamed user left to the new user_id, keeping recorded names', async () => {
		await withStore('uploads-rename', { uploads: UPLOADS }, (store, clock, state) => {
			register(store, clock, 'oscar');
			register(store, clock, 'peggy');
			const theirs = post(store, clock, 'oscar', { body: { text: 'mine', embeds: [{ kind: 'upload' }] } });
			const messageId = theirs.result.message_id as string;
			const embedId = (theirs.message!.body!.embeds as Array<{ embed_id: string }>)[0].embed_id;
			post(store, clock, 'oscar', { message_id: messageId, body: { text: 'mine, edited', embeds: [{ embed_id: embedId, kind: 'upload' }] } });
			const kept = post(store, clock, 'peggy', { body: { text: 'hello' } });
			const react = (userId: string, id: string) => store.messages.commit({ userId, ipKey: `ip-${userId}`, method: 'reactions', now: clock.value, params: { message_id: id, emojis: ['👍'] }, identity: { user_id: userId, name: `Name of ${userId}` } });
			react('oscar', kept.result.message_id as string);
			react('peggy', kept.result.message_id as string);
			react('peggy', messageId);
			// A move re-logs every reaction set on the message in one record.
			const thread = store.messages.commit({ userId: 'peggy', ipKey: 'ip-peggy', method: 'room_set', now: clock.value, params: { parent_room_id: 'general', title: 'T' }, identity: { user_id: 'peggy' } });
			post(store, clock, 'peggy', { message_id: kept.result.message_id, room_id: thread.room!.room_id, body: { text: 'hello' } });

			expect(store.accounts.rename({ from: 'oscar', to: 'oskar', now: clock.value }).name).toBe('Name of oscar');
			expect(store.ops.accountingStatus().unsafe).toBe(false);
			const sql = state.storage.sql;
			const dump = (table: string) => sql.exec(`SELECT * FROM ${table}`).toArray().map((row) => JSON.stringify(row)).join('\n');
			for (const table of ['records', 'message_state', 'reaction_state', 'uploads', 'accepted_requests', 'principal_limits', 'memberships']) {
				expect(dump(table)).not.toMatch(/"oscar"|user:oscar/);
			}
			const records = sql.exec<{ kind: string; record_json: string }>('SELECT kind, record_json FROM records').toArray().map((row) => ({ kind: row.kind, record: JSON.parse(row.record_json) }));
			const messages = records.filter((row) => row.kind === 'message' && row.record.message_id === messageId);
			expect(messages).toHaveLength(2);
			for (const { record } of messages) expect(record.from).toEqual({ user_id: 'oskar', name: 'Name of oscar' });
			const moved = records.find((row) => row.kind === 'reactions' && row.record.room_id === thread.room!.room_id && row.record.reactions.length > 1);
			expect(moved!.record.reactions.map((set: { from: { user_id: string } }) => set.from.user_id).sort()).toEqual(['oskar', 'peggy']);
			expect(records.some((row) => row.kind === 'membership' && row.record.members.some((member: { user: { user_id: string } }) => member.user.user_id === 'oskar'))).toBe(true);
			expect(sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM uploads WHERE owner_id = 'oskar'").one().count).toBe(1);
			expect(sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM principal_limits WHERE principal_key = 'user:oskar'").one().count).toBeGreaterThan(0);

			// The message is still theirs to edit, and their reaction set theirs to change.
			const edited = post(store, clock, 'oskar', { message_id: messageId, body: { text: 'edited after the rename', embeds: [{ embed_id: embedId, kind: 'upload' }] } });
			expect(edited.message!.from.user_id).toBe('oskar');
			expect(react('oskar', kept.result.message_id as string).result).toBeDefined();
			expect(() => post(store, clock, 'peggy', { message_id: messageId, body: { text: 'not mine' } })).toThrow();
		});
	});
});

describe('upload tokens', () => {
	it('signs write tokens that expire and refuse any change', async () => {
		const grant = { key: 'f/AAAAAAAAAAAAAAAAAAAAAA', maxBytes: 1_000, expiresMs: 2_000_000 };
		const token = await signUploadToken('secret-0123456789abcdef0123456789', grant);
		expect(await verifyUploadToken('secret-0123456789abcdef0123456789', token, 1_000_000)).toEqual(grant);
		expect(await verifyUploadToken('secret-0123456789abcdef0123456789', token, 2_000_000)).toBeNull();
		expect(await verifyUploadToken('another-secret-0123456789abcdef012', token, 1_000_000)).toBeNull();
		expect(await verifyUploadToken('secret-0123456789abcdef0123456789', token.replace('.1000.', '.9999.'), 1_000_000)).toBeNull();
		expect(await verifyUploadToken('secret-0123456789abcdef0123456789', 'f.x.1.2.sig', 1_000_000)).toBeNull();
	});
});

describe('uploads end to end', () => {
	let nextIp = 1;
	const ADMIN_TOKEN = 'admin-token-0123456789abcdef';
	const connect = (origin: string | null = 'http://localhost:5173') => open({ ip: `203.0.113.${nextIp++}`, origin });

	async function setAdminToken(value: string | undefined): Promise<void> {
		await runInDurableObject(stub(), (instance) => {
			const server = instance as unknown as { config: { adminToken?: string } };
			server.config = { ...server.config, adminToken: value };
		});
	}
	beforeEach(() => setAdminToken(ADMIN_TOKEN));
	afterEach(() => setAdminToken(undefined));

	async function signedIn(userId: string): Promise<Peer> {
		const token = await runInDurableObject(stub(), async (instance) => {
			const runtime = instance as unknown as { store: Store; issueSession(userId: string, origin: string, now: number): Promise<string> };
			runtime.store.accounts.register({
				userId, name: `Name of ${userId}`, userHandle: `handle-${userId}`, now: Date.now(), ipKey: `ip-${userId}`,
				credential: { credentialId: `cred-${userId}`, userId, publicKey: 'AAAA', counter: 0 },
			});
			return runtime.issueSession(userId, 'http://localhost:5173', Date.now());
		});
		const peer = await connect();
		await peer.next();
		expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(userId);
		return peer;
	}

	const put = (url: string, body: Uint8Array) => SELF.fetch(url, { method: 'PUT', body: body as Uint8Array<ArrayBuffer>, headers: { 'Content-Length': String(body.byteLength) } });
	const media = () => env.MEDIA!;
	const isMessage = (messageId: string) => (frame: Frame) => frame.method === 'message' && frame.params.message_id === messageId;

	it('writes an image to write_url once and publishes the completed embed', async () => {
		const userId = unique('uploader');
		const peer = await signedIn(userId);
		try {
			const { frame, skipped } = await exchange(peer, 'post', 'message', { body: { text: 'a dot', embeds: [{ kind: 'upload', title: 'dot.png' }] } });
			const messageId = frame.result.message_id;
			// The broadcast came first, with the embed pending.
			expect(skipped.find(isMessage(messageId))!.params.body.embeds).toEqual([{ embed_id: expect.any(String), kind: 'upload', title: 'dot.png' }]);
			const [embed] = frame.result.embeds;
			expect(embed).toEqual({ embed_id: expect.any(String), kind: 'upload', write_url: expect.stringMatching(/^https:\/\/demo\.test\/w\/f\./) });

			const preflight = await SELF.fetch(embed.write_url, { method: 'OPTIONS' });
			expect(preflight.status).toBe(204);
			expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('PUT');
			expect((await put(embed.write_url.replace(/.$/, (last: string) => (last === 'A' ? 'B' : 'A')), png())).status).toBe(403);
			expect((await put(embed.write_url, png(4, 2))).status).toBe(204);
			const completed = (await until(peer, isMessage(messageId))).frame.params.body.embeds[0];
			expect(completed).toMatchObject({ embed_id: embed.embed_id, kind: 'upload', title: 'dot.png', url: expect.stringMatching(/^https:\/\/media\.test\/f\//), og: { title: 'dot.png', image: { type: 'image/png', width: 4, height: 2 } } });
			const key = completed.url.slice('https://media.test/'.length);
			const object = await media().get(key);
			expect(object?.httpMetadata?.contentType).toBe('image/png');
			// A write_url writes once.
			expect((await put(embed.write_url, png())).status).toBe(409);
			expect((await media().get(key))?.size).toBe(64);
			// Deleting the message deletes its image.
			await request(peer, 'delete', 'message', { message_id: messageId, deleted: true });
			await expect.poll(async () => await media().head(key)).toBeNull();
		} finally { peer.close(); }
	});

	it('writes a voice clip and publishes it as og.audio; an avatar refuses audio', async () => {
		const peer = await signedIn(unique('speaker'));
		try {
			const { frame } = await exchange(peer, 'post', 'message', { body: { embeds: [{ kind: 'upload', title: 'voice-message.webm' }] } });
			const messageId = frame.result.message_id;
			// As MediaRecorder types it, with its codecs (ext:media matches the type alone).
			const body = webm();
			const written = await SELF.fetch(frame.result.embeds[0].write_url, { method: 'PUT', body: body as Uint8Array<ArrayBuffer>, headers: { 'Content-Length': String(body.byteLength), 'Content-Type': 'audio/webm;codecs=opus' } });
			expect(written.status).toBe(204);
			const completed = (await until(peer, isMessage(messageId))).frame.params.body.embeds[0];
			expect(completed).toEqual({ embed_id: frame.result.embeds[0].embed_id, kind: 'upload', title: 'voice-message.webm', url: expect.stringMatching(/^https:\/\/media\.test\/f\//), og: { title: 'voice-message.webm', audio: { url: completed.url, type: 'audio/webm' } } });
			expect((await media().get(completed.url.slice('https://media.test/'.length)))?.httpMetadata?.contentType).toBe('audio/webm');

			const avatar = await request(peer, 'avatar', 'command', { body: { text: '/avatar', embeds: [{ kind: 'upload' }] } });
			expect((await put(avatar.result.embeds[0].write_url, webm())).status).toBe(415);
		} finally { peer.close(); }
	});

	it('writes a Markdown file as UTF-8 text with only its title, which an avatar refuses', async () => {
		const peer = await signedIn(unique('writer'));
		try {
			const { frame } = await exchange(peer, 'post', 'message', { body: { embeds: [{ kind: 'upload', title: 'message.md' }] } });
			const messageId = frame.result.message_id;
			const body = new TextEncoder().encode('# Plan\n\n- canary 🐤\n');
			const written = await SELF.fetch(frame.result.embeds[0].write_url, { method: 'PUT', body: body as Uint8Array<ArrayBuffer>, headers: { 'Content-Length': String(body.byteLength), 'Content-Type': 'text/markdown' } });
			expect(written.status).toBe(204);
			const completed = (await until(peer, isMessage(messageId))).frame.params.body.embeds[0];
			expect(completed).toEqual({ embed_id: frame.result.embeds[0].embed_id, kind: 'upload', title: 'message.md', url: expect.stringMatching(/^https:\/\/media\.test\/f\//), og: { title: 'message.md' } });
			expect((await media().get(completed.url.slice('https://media.test/'.length)))?.httpMetadata?.contentType).toBe('text/markdown; charset=utf-8');

			const avatar = await request(peer, 'avatar', 'command', { body: { text: '/avatar', embeds: [{ kind: 'upload' }] } });
			expect((await put(avatar.result.embeds[0].write_url, body)).status).toBe(415);

			// Declared Markdown stays text, even where its first bytes look like an image's.
			const gif = await request(peer, 'gif', 'message', { body: { embeds: [{ kind: 'upload', title: 'formats.md' }] } });
			const lookalike = new TextEncoder().encode('GIF89a is the animated one.\n');
			expect((await SELF.fetch(gif.result.embeds[0].write_url, { method: 'PUT', body: lookalike as Uint8Array<ArrayBuffer>, headers: { 'Content-Length': String(lookalike.byteLength), 'Content-Type': 'text/markdown' } })).status).toBe(204);
			const kept = (await until(peer, isMessage(gif.result.message_id))).frame.params.body.embeds[0];
			expect(kept.og).toEqual({ title: 'formats.md' });
			expect((await media().get(kept.url.slice('https://media.test/'.length)))?.httpMetadata?.contentType).toBe('text/markdown; charset=utf-8');
		} finally { peer.close(); }
	});

	it('takes a .txt file declared text/plain, kept as Markdown, and counts what it refuses by the declared type', async () => {
		const { of, dataset } = metricSink();
		const metered = { ...env, METRICS: dataset } as unknown as Env;
		const peer = await signedIn(unique('writer'));
		try {
			const post = async (title: string) => (await request(peer, title, 'message', { body: { text: title, embeds: [{ kind: 'upload', title }] } })).result;
			const write = async (url: string, body: Uint8Array, type?: string) => (await fetchEntry(new Request(url, { method: 'PUT', body: body as Uint8Array<ArrayBuffer>, headers: { 'Content-Length': String(body.byteLength), ...(type ? { 'Content-Type': type } : {}) } }), metered)).status;
			const text = new TextEncoder().encode('Notes, 8 KB of them. 🐤\n'.repeat(300));

			const notes = await post('notes.txt');
			// A type it does not keep leaves the write open, so the same write_url then works.
			expect(await write(notes.embeds[0].write_url, text, 'application/x-www-form-urlencoded')).toBe(415);
			expect(await write(notes.embeds[0].write_url, text, `text/${'x'.repeat(200)}`)).toBe(415);
			expect(await write(notes.embeds[0].write_url, text, 'text/plain; charset=utf-8')).toBe(204);
			const kept = (await until(peer, isMessage(notes.message_id))).frame.params.body.embeds[0];
			expect(kept.og).toEqual({ title: 'notes.txt' });
			const object = await media().get(kept.url.slice('https://media.test/'.length));
			expect(object?.httpMetadata?.contentType).toBe('text/markdown; charset=utf-8');
			expect(await object?.text()).toBe(new TextDecoder().decode(text));

			// Declared as text, it is kept only as text: not an image, nor other bytes.
			expect(await write((await post('photo.txt')).embeds[0].write_url, png(), 'text/plain')).toBe(415);
			expect(await write((await post('archive')).embeds[0].write_url, new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0]))).toBe(415);
			expect(of('upload_refused').map((point) => point.blobs.slice(1))).toEqual([['declared', 'application/x-www-form-urlencoded'], ['declared', 'other'], ['contents', 'text/plain'], ['contents', 'none']]);
		} finally { peer.close(); }
	});

	it('takes text only where the media origin is never sniffed: MEDIA_NOSNIFF, or the Worker serving its own uploads', async () => {
		const textFiles = (overrides: Record<string, string | undefined>) => loadConfig({ ...env, ...overrides } as Env).uploads?.textFiles;
		expect(textFiles({})).toBe(true);
		expect(textFiles({ MEDIA_NOSNIFF: undefined })).toBe(false);
		expect(textFiles({ MEDIA_NOSNIFF: 'false' })).toBe(false);
		expect(textFiles({ MEDIA_NOSNIFF: undefined, MEDIA_ORIGIN: 'https://demo.test' })).toBe(true);
		expect(() => textFiles({ MEDIA_NOSNIFF: 'yes' })).toThrow('MEDIA_NOSNIFF must be true or false');
		// Malformed fails even where the Worker serves its own uploads and doesn't need it.
		expect(() => textFiles({ MEDIA_NOSNIFF: 'yes', MEDIA_ORIGIN: 'https://demo.test' })).toThrow('MEDIA_NOSNIFF must be true or false');
		// What writes keep and ext:media lists.
		for (const type of ['text/markdown', 'text/plain']) {
			expect(attachmentTypes({ textFiles: false })).not.toContain(type);
			expect(attachmentTypes({ textFiles: true })).toContain(type);
		}

		// A media host that may sniff takes no text, declared or not.
		const peer = await signedIn(unique('writer'));
		try {
			const { frame } = await exchange(peer, 'post', 'message', { body: { text: 'notes', embeds: [{ kind: 'upload', title: 'notes.md' }] } });
			const sniffed = { ...env, MEDIA_NOSNIFF: undefined } as Env;
			const body = new TextEncoder().encode('# Notes\n');
			const write = (type?: string) => fetchEntry(new Request(frame.result.embeds[0].write_url, { method: 'PUT', body, headers: { 'Content-Length': String(body.byteLength), ...(type ? { 'Content-Type': type } : {}) } }), sniffed);
			expect((await write('text/markdown')).status).toBe(415);
			expect((await write('text/plain')).status).toBe(415);
			expect((await write()).status).toBe(415);
		} finally { peer.close(); }
	});

	it('refuses a write with 429 while the day\'s uploads are spent, leaving it pending to write after', async () => {
		const peer = await signedIn(unique('uploader'));
		// The server's daily count, as claimed writes charge it.
		const setGlobal = (count: number | null) => runInDurableObject(stub(), (_instance, state) => {
			if (count === null) return void state.storage.sql.exec("DELETE FROM principal_limits WHERE scope = 'upload' AND principal_key = 'global'");
			state.storage.sql.exec(
				`INSERT INTO principal_limits (scope, principal_key, day, uploads_day, updated_ms) VALUES ('upload', 'global', ?, ?, ?)
				 ON CONFLICT (scope, principal_key) DO UPDATE SET day = excluded.day, uploads_day = excluded.uploads_day`,
				new Date().toISOString().slice(0, 10), count, Date.now(),
			);
		});
		const before = await runInDurableObject(stub(), (_instance, state) =>
			state.storage.sql.exec<{ uploads_day: number }>("SELECT uploads_day FROM principal_limits WHERE scope = 'upload' AND principal_key = 'global'").toArray()[0]?.uploads_day ?? null);
		try {
			const { frame } = await exchange(peer, 'post', 'message', { body: { text: 'later', embeds: [{ kind: 'upload' }] } });
			await setGlobal(UPLOAD_POLICY!.uploadsPerDay);
			const closed = await put(frame.result.embeds[0].write_url, png());
			expect(closed.status).toBe(429);
			expect(Number(closed.headers.get('Retry-After'))).toBeGreaterThan(0);
			expect(closed.headers.get('Access-Control-Expose-Headers')).toContain('Retry-After');
			// Not used up: once the count allows it, the same write_url writes.
			await setGlobal(0);
			expect((await put(frame.result.embeds[0].write_url, png())).status).toBe(204);
		} finally {
			await setGlobal(before);
			peer.close();
		}
	});

	it('refuses what it does not keep and publishes the message without it', async () => {
		const peer = await signedIn(unique('uploader'));
		try {
			const { frame } = await exchange(peer, 'post', 'message', { body: { text: 'not an image', embeds: [{ kind: 'upload' }] } });
			const tooBig = new Uint8Array(UPLOAD_POLICY!.maxFileBytes + 1);
			expect((await put(frame.result.embeds[0].write_url, tooBig)).status).toBe(413);
			// A declared type the server does not keep is refused before the body
			// is read (ext:media), and leaves the write open; parameters are ignored.
			const typed = (type: string, body: Uint8Array) => SELF.fetch(frame.result.embeds[0].write_url, { method: 'PUT', body: body as Uint8Array<ArrayBuffer>, headers: { 'Content-Length': String(body.byteLength), 'Content-Type': type } });
			expect((await typed('text/html', png())).status).toBe(415);
			expect((await typed('image/svg+xml', png())).status).toBe(415);
			// A ZIP: neither an image, audio, nor text.
			expect((await put(frame.result.embeds[0].write_url, new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0]))).status).toBe(415);
			expect((await until(peer, isMessage(frame.result.message_id))).frame.params.body.embeds).toEqual([]);
		} finally { peer.close(); }
	});

	it('lets a bot set its avatar with /avatar and stream live text, but not invite bots or devices', async () => {
		const ownerId = unique('owner');
		const owner = await signedIn(ownerId);
		const bot = await connect(null);
		try {
			const invited = await exchange(owner, 'invite', 'command', { body: { text: '/invite-bot' } });
			const notice = invited.skipped.find((frame) => frame.method === 'message' && frame.params.from?.user_id === '~private')!;
			const token = /```\n(apron_bot_[A-Za-z0-9_-]+)\n```/.exec(notice.params.body.text)![1];
			await bot.next();
			const botId = (await request(bot, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id;
			expect(botId).toBe(`bot_${ownerId}`);

			// /help lists what it may run: /avatar and live text, not the commands for owners.
			const help = await exchange(bot, 'help', 'command', { body: { text: '/help' } });
			const listed = help.skipped.find((frame) => frame.method === 'message')!.params.body.text;
			for (const name of ['/avatar', '/embed-append', '/embed-terminal']) expect(listed).toContain(`\`${name}`);
			for (const name of ['/invite-bot', '/invite-device', '/passkeys']) expect(listed).not.toContain(`\`${name}`);
			for (const text of ['/invite-bot', '/invite-device add laptop', '/passkeys']) {
				expect((await request(bot, `deny-${text}`, 'command', { body: { text } })).error).toMatchObject({ code: -32001, message: `Bots can't use /${text.slice(1).split(' ')[0]}` });
			}

			// Its avatar is set like anyone's, and its owner sees it.
			const started = await request(bot, 'avatar', 'command', { body: { text: '/avatar', embeds: [{ kind: 'upload' }] } });
			expect((await put(started.result.embeds[0].write_url, png())).status).toBe(204);
			const you = (await until(bot, (frame) => frame.method === 'user' && frame.params.you?.avatar !== undefined)).frame.params.you;
			expect(you).toMatchObject({ user_id: botId, avatar: expect.stringMatching(/^https:\/\/media\.test\/a\//) });
			expect((await until(owner, (frame) => frame.method === 'user' && frame.params.new?.user_id === botId)).frame.params.new.avatar).toBe(you.avatar);

			// Live text: /embed-append starts one, and /embed-terminal is refused only
			// by the one-open-at-a-time rule everyone has, not for being a bot.
			expect((await request(bot, 'live-append', 'command', { room_id: 'general', body: { text: '/embed-append' } })).result).toBeDefined();
			expect((await request(bot, 'live-terminal', 'command', { room_id: 'general', body: { text: '/embed-terminal build' } })).error.message).toMatch(/^You already have a live text open/);
		} finally { owner.close(); bot.close(); }
	});

	it('sets an avatar with /avatar, shows it in current user objects, and removes it with me', async () => {
		const userId = unique('avatar');
		const peer = await signedIn(userId);
		try {
			const started = await request(peer, 'avatar', 'command', { body: { text: '/avatar', embeds: [{ kind: 'upload' }] } });
			const [embed] = started.result.embeds;
			expect(embed.write_url).toMatch(/^https:\/\/demo\.test\/w\/a\./);
			expect((await put(embed.write_url, png())).status).toBe(204);
			const you = (await until(peer, (frame) => frame.method === 'user')).frame.params.you;
			expect(you).toEqual({ user_id: userId, name: `Name of ${userId}`, avatar: expect.stringMatching(/^https:\/\/media\.test\/a\//), roles: [], ext: { permissions: { add_members: true } }, status: 'online' });
			// Kept by browsers a week: its key is new whenever it changes.
			expect((await media().head(you.avatar.slice('https://media.test/'.length)))?.httpMetadata?.cacheControl).toBe('public, max-age=604800, s-maxage=86400, immutable');
			expect((await request(peer, 'me', 'me', {})).result.you.avatar).toBe(you.avatar);
			// A message's author is a recorded object, without the avatar.
			const posted = await exchange(peer, 'post', 'message', { body: { text: 'hi' } });
			expect(posted.skipped.find(isMessage(posted.frame.result.message_id))!.params.from).toEqual({ user_id: userId, name: `Name of ${userId}` });
			const removed = await exchange(peer, 'remove', 'me', { avatar: '' });
			expect(removed.frame.result.you.avatar).toBe('');
			expect(removed.skipped.find((frame) => frame.method === 'user')!.params.you.avatar).toBe('');
			expect((await request(peer, 'bad', 'command', { body: { text: '/avatar' } })).error.code).toBe(-32602);
		} finally { peer.close(); }
	});

	it('lets an admin set anyone\'s avatar, and an owner their bot\'s, with /avatar override', async () => {
		const ownerId = unique('owner');
		const owner = await signedIn(ownerId);
		const otherId = unique('other');
		const other = await signedIn(otherId);
		const admin = await connect(null);
		const override = (peer: Peer, id: string, text: string) => request(peer, id, 'command', { body: { text, embeds: [{ kind: 'upload' }] } });
		try {
			await admin.next();
			expect((await request(admin, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN })).result.you.user_id).toBe('admin');
			const invited = await exchange(owner, 'invite', 'command', { body: { text: '/invite-bot' } });
			expect(invited.frame.result).toEqual({});
			const botId = `bot_${ownerId}`;
			const botToken = /```\n(apron_bot_[A-Za-z0-9_-]+)\n```/.exec(invited.skipped.find((frame) => frame.method === 'message' && frame.params.from?.user_id === '~private')!.params.body.text)![1];

			// Owners see the form; their bot's avatar is theirs to set.
			const help = await exchange(owner, 'help', 'command', { body: { text: '/help' } });
			expect(help.skipped.find((frame) => frame.method === 'message')!.params.body.text).toContain('- `/avatar override @user`: Set the avatar of a bot you own, or as an admin anyone\'s, from one attached image');
			const started = await override(owner, 'own-bot', `/avatar override @${botId}`);
			expect((await put(started.result.embeds[0].write_url, png())).status).toBe(204);
			const changed = (await until(owner, (frame) => frame.method === 'user' && frame.params.new?.user_id === botId)).frame.params.new;
			expect(changed.avatar).toMatch(/^https:\/\/media\.test\/a\//);

			// Not another user's, nor someone else's bot.
			const refused = { code: -32001, message: 'Only an admin, or the owner of a bot, can set another user\'s avatar' };
			expect((await override(owner, 'other', `/avatar override @${otherId}`)).error).toMatchObject(refused);
			expect((await override(other, 'not-theirs', `/avatar override ${botId}`)).error).toMatchObject(refused);
			// A bot may not, even its owner's.
			const bot = await connect(null);
			await bot.next();
			expect((await request(bot, 'auth', 'auth', { scheme: 'token', token: botToken })).result.you.user_id).toBe(botId);
			expect((await override(bot, 'bot', `/avatar override ${ownerId}`)).error).toMatchObject(refused);
			bot.close();
			// A mistyped word is refused, rather than set the sender's own avatar.
			expect((await override(other, 'mistyped', `/avatar overide ${botId}`)).error).toMatchObject({ code: -32602, message: 'Usage: /avatar, or /avatar override @user' });
			// It names one user, and takes one image (each a policy violation, so spread over connections).
			for (const text of ['/avatar override', `/avatar override ${otherId} extra`]) {
				expect((await override(owner, `bad-${text}`, text)).error, text).toMatchObject({ code: -32602, message: 'Usage: /avatar, or /avatar override @user' });
			}
			expect((await override(admin, 'nobody', '/avatar override nobody_at_all')).error).toMatchObject({ code: -32602, message: 'Unknown user nobody_at_all' });
			expect((await request(admin, 'no-image', 'command', { body: { text: `/avatar override @${otherId}` } })).error).toMatchObject({ code: -32602, message: 'Attach one image to /avatar as an upload embed' });

			// An admin may set anyone's.
			const set = await override(admin, 'other', `/avatar override @${otherId}`);
			expect((await put(set.result.embeds[0].write_url, png())).status).toBe(204);
			const you = (await until(other, (frame) => frame.method === 'user' && frame.params.you?.avatar !== undefined)).frame.params.you;
			expect(you).toMatchObject({ user_id: otherId, avatar: expect.stringMatching(/^https:\/\/media\.test\/a\//) });
			expect((await request(other, 'me', 'me', {})).result.you.avatar).toBe(you.avatar);

			// A bot a mod named for its owner is theirs too (bot_owners, not bot_<owner>).
			expect((await request(admin, 'mod', 'command', { room_id: 'general', body: { text: `/role ${ownerId} mod` } })).result).toEqual({});
			const namedId = unique('bot_named');
			expect((await exchange(owner, 'named', 'command', { body: { text: `/invite-bot ${namedId}` } })).frame.result).toEqual({});
			const named = await override(owner, 'named-avatar', `/avatar override ${namedId}`);
			expect((await put(named.result.embeds[0].write_url, png())).status).toBe(204);
			expect((await until(owner, (frame) => frame.method === 'user' && frame.params.new?.user_id === namedId)).frame.params.new.avatar).toMatch(/^https:\/\/media\.test\/a\//);
		} finally { owner.close(); other.close(); admin.close(); }
	});

	/** Signs an existing user in on a new connection. */
	async function resume(userId: string): Promise<Peer> {
		const token = await runInDurableObject(stub(), (instance) => (instance as unknown as { issueSession(userId: string, origin: string, now: number): Promise<string> }).issueSession(userId, 'http://localhost:5173', Date.now()));
		const peer = await connect();
		await peer.next();
		expect((await request(peer, 'auth', 'auth', { scheme: 'token', token })).result.you.user_id).toBe(userId);
		return peer;
	}

	/** Moves a user's avatar to one day before it expires. */
	const nearExpiry = (userId: string) => runInDurableObject(stub(), (_instance, state) => {
		const soon = Date.now() + 86_400_000;
		state.storage.sql.exec('UPDATE identities SET avatar_expires_ms = ? WHERE user_id = ?', soon, userId);
		state.storage.sql.exec("UPDATE uploads SET expires_ms = ? WHERE owner_id = ? AND purpose = 'avatar'", soon, userId);
		return state.storage.sql.exec<{ avatar_url: string }>('SELECT avatar_url FROM identities WHERE user_id = ?', userId).one().avatar_url;
	});
	const avatarExpiry = (userId: string) => runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ avatar_url: string; avatar_expires_ms: number }>('SELECT avatar_url, avatar_expires_ms FROM identities WHERE user_id = ?', userId).one());

	it('writes an avatar again when its owner signs in within avatarRefreshSeconds of its expiry, and drops one whose object is gone', async () => {
		const userId = unique('regular');
		const first = await signedIn(userId);
		const started = await request(first, 'avatar', 'command', { body: { text: '/avatar', embeds: [{ kind: 'upload' }] } });
		expect((await put(started.result.embeds[0].write_url, png())).status).toBe(204);
		await until(first, (frame) => frame.method === 'user');
		first.close();
		const url = await nearExpiry(userId);
		const key = url.slice('https://media.test/'.length);
		// Stored with the day browsers kept avatars before: written again, it takes the week.
		const stored = (await media().get(key))!;
		await media().put(key, await stored.arrayBuffer(), { httpMetadata: { ...stored.httpMetadata, cacheControl: 'public, max-age=86400' } });
		const uploaded = (await media().head(key))!.uploaded.getTime();
		const second = await resume(userId);
		await expect.poll(async () => (await avatarExpiry(userId)).avatar_expires_ms).toBeGreaterThan(Date.now() + (UPLOADS.avatarRetentionSeconds - 86_400) * 1_000);
		expect((await media().head(key))!.uploaded.getTime()).toBeGreaterThanOrEqual(uploaded);
		expect((await media().head(key))!.httpMetadata).toMatchObject({ contentType: 'image/png', cacheControl: 'public, max-age=604800, s-maxage=86400, immutable' });
		second.close();
		// The bucket already deleted it: signing in removes the avatar.
		await nearExpiry(userId);
		await media().delete(key);
		const third = await resume(userId);
		try {
			await expect.poll(async () => (await avatarExpiry(userId)).avatar_url).toBe('');
			expect((await until(third, (frame) => frame.method === 'user')).frame.params.you.avatar).toBe('');
		} finally { third.close(); }
	});

	it('drops an invisible user\'s missing avatar at sign-in without telling others they connected', async () => {
		const userId = unique('hidden');
		const first = await signedIn(userId);
		const started = await request(first, 'avatar', 'command', { body: { text: '/avatar', embeds: [{ kind: 'upload' }] } });
		expect((await put(started.result.embeds[0].write_url, png())).status).toBe(204);
		await until(first, (frame) => frame.method === 'user');
		expect((await request(first, 'invisible', 'me', { status: 'invisible' })).result.you.status).toBe('invisible');
		first.close();
		const watcher = await signedIn(unique('watcher'));
		try {
			await exchange(watcher, 'sync-before', 'me', {});
			// The bucket already deleted it: signing in removes the avatar.
			const url = await nearExpiry(userId);
			await media().delete(url.slice('https://media.test/'.length));
			const back = await resume(userId);
			try {
				await expect.poll(async () => (await avatarExpiry(userId)).avatar_url).toBe('');
				// The user's own connection is told; others are not, since an
				// invisible user's sign-in must not show.
				expect((await until(back, (frame) => frame.method === 'user')).frame.params.you).toMatchObject({ user_id: userId, avatar: '', status: 'invisible' });
				const seen = (await exchange(watcher, 'sync-after', 'me', {})).skipped;
				expect(JSON.stringify(seen)).not.toContain(userId);
			} finally { back.close(); }
		} finally { watcher.close(); }
	});

	it('advertises ext:media only where uploads are configured, naming the media origin only when it is not the server\'s', async () => {
		const setUploads = (uploads: unknown) => runInDurableObject(stub(), (instance) => {
			const server = instance as unknown as { config: { uploads?: unknown } };
			const original = server.config.uploads;
			server.config = { ...server.config, uploads };
			return original;
		});
		const announced = async () => {
			const peer = await connect();
			try { return (await peer.next()).params; } finally { peer.close(); }
		};
		const original = await setUploads(undefined);
		try {
			const bare = await announced();
			expect(bare.capabilities).not.toContain('ext:media');
			expect(bare.ext).not.toHaveProperty('media');
			await setUploads({ ...(original as object), mediaOrigin: 'https://demo.test' });
			const same = await announced();
			expect(same.ext.media).not.toHaveProperty('origins');
			expect(same.ext.media.upload['image/png']).toEqual({ max_bytes: UPLOAD_POLICY!.maxFileBytes });
			expect(same.ext.media.avatar['image/png']).toEqual({ max_bytes: UPLOAD_POLICY!.maxAvatarBytes });
			// Audio is kept as an attachment only, never as an avatar.
			expect(same.ext.media.upload['audio/webm']).toBeDefined();
			expect(same.ext.media.avatar['audio/webm']).toBeUndefined();
		} finally { await setUploads(original); }
	});

	it('/toggle uploads turns uploads off and on for admins, saying which', async () => {
		const user = await signedIn(unique('toggler'));
		const admin = await connect(null);
		await admin.next();
		expect((await request(admin, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN })).result.you.user_id).toBe('admin');
		const notice = (skipped: Frame[]) => skipped.find((frame) => frame.params?.from?.user_id === '~private')!.params.body.text;
		const toggle = (id: string) => exchange(admin, id, 'command', { room_id: 'general', body: { text: '/toggle uploads' } });
		try {
			const off = await toggle('off');
			expect(off.frame.result).toEqual({});
			expect(notice(off.skipped)).toMatch(/^Uploads are now \*\*off\*\*/);
			const refused = await request(user, 'post', 'message', { body: { text: 'x', embeds: [{ kind: 'upload' }] } });
			expect(refused.error.message).toBe('Uploads are turned off here');
			expect((await request(user, 'avatar', 'command', { body: { text: '/avatar', embeds: [{ kind: 'upload' }] } })).error.code).toBe(-32602);
			const late = await connect();
			const offered = (await late.next()).params;
			expect(offered.capabilities).not.toContain('embed:upload');
			// Uploads already made are still served from the media origin, but nothing more is accepted.
			expect(offered.capabilities).toContain('ext:media');
			expect(offered.ext.media).toEqual({ origins: [MEDIA] });
			late.close();
			const on = await toggle('on');
			expect(notice(on.skipped)).toBe('Uploads are now **on**.');
			expect((await request(user, 'post2', 'message', { body: { text: 'y', embeds: [{ kind: 'upload' }] } })).result.embeds).toHaveLength(1);
			const fresh = await connect();
			const back = (await fresh.next()).params;
			expect(back.capabilities).toContain('embed:upload');
			expect(Object.keys(back.ext.media)).toEqual(['origins', 'upload', 'avatar', 'emoji']);
			fresh.close();
			expect((await request(user, 'nope', 'command', { body: { text: '/toggle uploads' } })).error.code).toBe(-32001);
			expect((await request(admin, 'bad', 'command', { room_id: 'general', body: { text: '/toggle typing' } })).error.message).toBe('Usage: /toggle activity|uploads|presence|addmember|livetext');
		} finally { user.close(); admin.close(); }
	});

	it('/toggle activity turns typing relays and the activity cap off and on', async () => {
		const admin = await connect(null);
		await admin.next();
		expect((await request(admin, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN })).result.you.user_id).toBe('admin');
		const notice = (skipped: Frame[]) => skipped.find((frame) => frame.params?.from?.user_id === '~private')!.params.body.text;
		const toggle = (id: string) => exchange(admin, id, 'command', { room_id: 'general', body: { text: '/toggle activity' } });
		const guests = async () => {
			const alice = await connect();
			const server = await alice.next();
			const bob = await connect();
			await bob.next();
			await request(alice, 'auth', 'auth', { scheme: 'guest' });
			await request(bob, 'auth', 'auth', { scheme: 'guest' });
			return { alice, bob, caps: server.params.capabilities as string[] };
		};
		try {
			// Tests run with ACTIVITY=false: the first toggle turns it on.
			const on = await toggle('on');
			expect(notice(on.skipped)).toBe('Activity is now **on**: typing is relayed, and new connections are offered it.');
			const live = await guests();
			expect(live.caps).toContain('activity');
			live.alice.send({ method: 'activity', params: { room_id: 'general', typing: 5 } });
			expect((await until(live.bob, (frame) => frame.method === 'activity')).frame.params).toMatchObject({ room_id: 'general', typing: 5 });
			live.alice.close(); live.bob.close();
			// Back to the deployment's default: off again, and the override is gone.
			const off = await toggle('off');
			expect(notice(off.skipped)).toBe('Activity is now **off**: typing is no longer relayed, and new connections are not offered it.');
			const quiet = await guests();
			expect(quiet.caps).not.toContain('activity');
			// Only a notification: with an `id` it gets no reply either way (§1).
			quiet.alice.send({ id: 'typing', method: 'activity', params: { room_id: 'general', typing: 5 } });
			expect((await exchange(quiet.alice, 'after-typing', 'me', {})).skipped.filter((frame) => frame.id === 'typing')).toEqual([]);
			quiet.alice.close(); quiet.bob.close();
			expect(await runInDurableObject(stub(), (instance) => (instance as unknown as { store: Store }).store.server.toggle('activity'))).toBeUndefined();
		} finally { admin.close(); }
	});

	it('adds, replaces and removes custom emoji with /emoji, publishing each catalog at a new catalog_url (ext:emoji)', async () => {
		const admin = await connect(null);
		await admin.next();
		expect((await request(admin, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN })).result.you.user_id).toBe('admin');
		const watcher = await connect();
		const user = await signedIn(unique('reactor'));
		const keyOf = (url: string) => url.slice('https://media.test/'.length);
		const serverFrame = async (peer: Peer) => (await until(peer, (frame) => frame.method === 'server')).frame.params;
		const add = async (id: string, image: Uint8Array, key = ':partyparrot:') => {
			const started = await request(admin, id, 'command', { room_id: 'general', body: { text: `/emoji add ${key}`, embeds: [{ kind: 'upload' }] } });
			expect(started.result.embeds[0].write_url).toMatch(/^https:\/\/demo\.test\/w\/e\./);
			return put(started.result.embeds[0].write_url, image);
		};
		try {
			// No catalog yet: the extension is not offered.
			const before = (await watcher.next()).params;
			expect(before.capabilities).not.toContain('ext:emoji');
			expect(before.ext).not.toHaveProperty('emoji');
			// Admins only, listed in their /help; a key is :name:, with one image.
			const help = await exchange(admin, 'help', 'command', { room_id: 'general', body: { text: '/help' } });
			expect(help.skipped.find((frame) => frame.params?.from?.user_id === '~private')!.params.body.text).toContain('`/emoji add :<name>:`');
			expect((await request(user, 'not-admin', 'command', { body: { text: '/emoji add :mine:', embeds: [{ kind: 'upload' }] } })).error.code).toBe(-32001);
			expect((await request(admin, 'no-colons', 'command', { body: { text: '/emoji add partyparrot', embeds: [{ kind: 'upload' }] } })).error.code).toBe(-32602);
			expect((await request(admin, 'no-image', 'command', { body: { text: '/emoji add :partyparrot:' } })).error.code).toBe(-32602);
			expect((await request(admin, 'unknown', 'command', { body: { text: '/emoji remove :partyparrot:' } })).error.code).toBe(-32602);
			// Not an image: refused, and nothing changes.
			const started = await request(admin, 'audio', 'command', { room_id: 'general', body: { text: '/emoji add :partyparrot:', embeds: [{ kind: 'upload' }] } });
			expect((await put(started.result.embeds[0].write_url, webm())).status).toBe(415);

			// An image becomes the key's, and every connection gets a new server frame.
			expect((await add('add', png(64, 32))).status).toBe(204);
			const first = await serverFrame(watcher);
			expect(first.capabilities).toContain('ext:emoji');
			const firstUrl: string = first.ext.emoji.catalog_url;
			expect(firstUrl).toMatch(/^https:\/\/media\.test\/e\/c\/[0-9a-f]{64}\.json$/);
			expect((await serverFrame(user)).ext.emoji.catalog_url).toBe(firstUrl);
			const published = await media().get(keyOf(firstUrl));
			expect(published?.httpMetadata).toMatchObject({ contentType: 'application/json', cacheControl: 'public, max-age=31536000, immutable' });
			const catalog = await published!.json<Record<string, { url: string }>>();
			expect(catalog).toEqual({ ':partyparrot:': { url: expect.stringMatching(/^https:\/\/media\.test\/e\/[A-Za-z0-9_-]{22}$/), width: 64, height: 32 } });
			const firstImage = keyOf(catalog[':partyparrot:'].url);
			expect((await media().head(firstImage))?.httpMetadata?.cacheControl).toBe('public, max-age=31536000, immutable');
			// A new connection is offered the same catalog.
			const late = await connect();
			expect((await late.next()).params.ext.emoji).toEqual({ catalog_url: firstUrl });
			late.close();

			// Reactions take keys the catalog has, beside emoji sequences.
			const posted = await request(user, 'post', 'message', { body: { text: 'party' } });
			const reacted = await exchange(user, 'react', 'reactions', { message_id: posted.result.message_id, emojis: [':partyparrot:', '\u2764'] });
			expect(reacted.frame.result).toEqual({});
			expect(reacted.skipped.find((frame) => frame.method === 'reactions')!.params.reactions[0].emojis).toEqual([':partyparrot:', '\u2764\uFE0F']);
			expect((await request(user, 'unknown-key', 'reactions', { message_id: posted.result.message_id, emojis: [':nope:'] })).error.code).toBe(-32602);
			expect((await request(user, 'case', 'reactions', { message_id: posted.result.message_id, emojis: [':PartyParrot:'] })).error.code).toBe(-32602);

			// A new image replaces the old; the catalog before, and the old image
			// it refers to, stay until the next change.
			expect((await add('replace', png(16, 16))).status).toBe(204);
			const secondUrl: string = (await serverFrame(watcher)).ext.emoji.catalog_url;
			expect(secondUrl).not.toBe(firstUrl);
			const replaced = await (await media().get(keyOf(secondUrl)))!.json<Record<string, { url: string }>>();
			expect(Object.keys(replaced)).toEqual([':partyparrot:']);
			expect(replaced[':partyparrot:']).toMatchObject({ width: 16, height: 16 });
			expect(await media().head(firstImage)).not.toBeNull();
			expect(await media().head(keyOf(firstUrl))).not.toBeNull();

			// Removing the last one withdraws the extension, and deletes the
			// catalog two back with the image only it had; the removed image
			// stays with the catalog before.
			const removed = await exchange(admin, 'remove', 'command', { room_id: 'general', body: { text: '/emoji remove :partyparrot:' } });
			expect(removed.frame.result).toEqual({});
			expect(removed.skipped.find((frame) => frame.params?.from?.user_id === '~private')!.params.body.text).toBe('Removed the custom emoji `:partyparrot:`.');
			const after = await serverFrame(watcher);
			expect(after.capabilities).not.toContain('ext:emoji');
			expect(after.ext).not.toHaveProperty('emoji');
			await expect.poll(async () => await media().head(firstImage)).toBeNull();
			await expect.poll(async () => await media().head(keyOf(firstUrl))).toBeNull();
			expect(await media().head(keyOf(secondUrl))).not.toBeNull();
			expect(await media().head(keyOf(replaced[':partyparrot:'].url))).not.toBeNull();
			// A removed key stays in a set that has it, so its user can still change their other reactions; nobody takes it up.
			const kept = await exchange(user, 'kept', 'reactions', { message_id: posted.result.message_id, emojis: [':partyparrot:'] });
			expect(kept.frame.result).toEqual({});
			expect(kept.skipped.find((frame) => frame.method === 'reactions')!.params.reactions[0].emojis).toEqual([':partyparrot:']);
			expect((await request(admin, 'taken-up', 'reactions', { message_id: posted.result.message_id, emojis: [':partyparrot:'] })).error.code).toBe(-32602);
			expect((await request(user, 'cleared', 'reactions', { message_id: posted.result.message_id, emojis: [] })).result).toEqual({});
			expect((await request(user, 'gone', 'reactions', { message_id: posted.result.message_id, emojis: [':partyparrot:'] })).error.code).toBe(-32602);

			// The next change deletes them; removing that emoji again leaves the catalog empty.
			expect((await add('other', png(), ':confetti:')).status).toBe(204);
			expect((await serverFrame(watcher)).capabilities).toContain('ext:emoji');
			await expect.poll(async () => await media().head(keyOf(replaced[':partyparrot:'].url))).toBeNull();
			await expect.poll(async () => await media().head(keyOf(secondUrl))).toBeNull();
			expect((await request(admin, 'remove-other', 'command', { room_id: 'general', body: { text: '/emoji remove :confetti:' } })).result).toEqual({});
			expect((await serverFrame(watcher)).capabilities).not.toContain('ext:emoji');
		} finally { admin.close(); watcher.close(); user.close(); }
	});

	it('lets mods and friends use /emoji too, and no other role (ext:emoji)', async () => {
		const admin = await connect(null);
		await admin.next();
		expect((await request(admin, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN })).result.you.user_id).toBe('admin');
		const userId = unique('curator');
		const user = await signedIn(userId);
		const help = async (id: string) => (await exchange(user, id, 'command', { room_id: 'general', body: { text: '/help' } })).skipped.find((frame) => frame.params?.from?.user_id === '~private')!.params.body.text as string;
		const role = async (id: string, name: string) => expect((await request(admin, id, 'command', { room_id: 'general', body: { text: `/role ${userId} ${name}` } })).result).toEqual({});
		const add = async (id: string, key: string) => {
			const started = await request(user, id, 'command', { room_id: 'general', body: { text: `/emoji add ${key}`, embeds: [{ kind: 'upload' }] } });
			expect((await put(started.result.embeds[0].write_url, png())).status).toBe(204);
		};
		const remove = async (id: string, key: string) => expect((await request(user, id, 'command', { room_id: 'general', body: { text: `/emoji remove ${key}` } })).result).toEqual({});
		try {
			// Without one of the roles, /help leaves it out and it is denied.
			await role('label', 'helper');
			expect(await help('help-label')).not.toContain('/emoji');
			expect((await request(user, 'denied', 'command', { room_id: 'general', body: { text: '/emoji remove :mine:' } })).error).toMatchObject({ code: -32001, message: '/emoji needs one of the roles admin, mod, friend' });
			// `friend` and `mod` each may add and remove.
			await role('friend', 'friend');
			expect(await help('help-friend')).toContain('`/emoji remove :<name>:`');
			await add('friend-add', ':mine:');
			await remove('friend-remove', ':mine:');
			await role('unfriend', 'friend');
			await role('mod', 'mod');
			await add('mod-add', ':ours:');
			await remove('mod-remove', ':ours:');
			// They still get no admin command.
			expect((await request(user, 'status', 'command', { room_id: 'general', body: { text: '/status' } })).error.code).toBe(-32001);
		} finally { admin.close(); user.close(); }
	});

	it('/server shows, sets and clears the server\'s title, description and avatar for admins, over its variables', async () => {
		const admin = await connect(null);
		await admin.next();
		expect((await request(admin, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN })).result.you.user_id).toBe('admin');
		const watcher = await connect();
		const user = await signedIn(unique('member'));
		const serverFrame = async (peer: Peer) => (await until(peer, (frame) => frame.method === 'server')).frame.params;
		const notice = (skipped: Frame[]) => skipped.find((frame) => frame.params?.from?.user_id === '~private')!.params.body.text as string;
		const command = (id: string, text: string, embeds?: unknown[]) => exchange(admin, id, 'command', { room_id: 'general', body: { text, ...(embeds ? { embeds } : {}) } });
		const configured = await runInDurableObject(stub(), (instance) => (instance as unknown as { config: { server: Record<string, string> } }).config.server);
		const setVariables = (server: Record<string, string>) => runInDurableObject(stub(), (instance) => {
			const runtime = instance as unknown as { config: { server: Record<string, string> } };
			runtime.config = { ...runtime.config, server };
		});
		try {
			// Nothing set: no title (not AUTH_PASSKEY_RP_NAME), description or avatar.
			const before = (await watcher.next()).params;
			expect(before).not.toHaveProperty('title');
			expect(before).not.toHaveProperty('description');
			expect(before).not.toHaveProperty('avatar');
			const shown = await command('show', '/server');
			expect(shown.frame.result).toEqual({});
			expect(notice(shown.skipped)).toBe([
				'This server\'s title, description and avatar, as clients show it:',
				'- **title**: none (clients show the server\'s address)',
				'- **description**: none',
				'- **avatar**: none',
			].join('\n'));
			// Admins only, listed in their /help.
			const help = await exchange(admin, 'help', 'command', { room_id: 'general', body: { text: '/help' } });
			for (const form of ['`/server`', '`/server avatar`', '`/server description [<text>]`', '`/server title [<text>]`']) expect(notice(help.skipped)).toContain(form);
			expect((await request(user, 'not-admin', 'command', { body: { text: '/server title Mine' } })).error.code).toBe(-32001);
			expect((await request(user, 'not-admin-show', 'command', { body: { text: '/server' } })).error.code).toBe(-32001);
			// The rules of SERVER_TITLE and SERVER_DESCRIPTION; unknown fields and stray attachments are refused.
			for (const [id, text] of [['long-title', `/server title ${'x'.repeat(81)}`], ['two-lines', '/server title two\nlines'], ['long-description', `/server description ${'x'.repeat(501)}`], ['control', '/server description a\u0007b'], ['unknown', '/server colour blue'], ['avatar-text', '/server avatar https://example.com/a.png']]) {
				expect((await request(admin, id, 'command', { body: { text } })).error.code).toBe(-32602);
			}
			expect((await request(admin, 'stray', 'command', { body: { text: '/server title Club', embeds: [{ kind: 'upload' }] } })).error.code).toBe(-32602);
			expect((await request(admin, 'two-images', 'command', { body: { text: '/server avatar', embeds: [{ kind: 'upload' }, { kind: 'upload' }] } })).error.code).toBe(-32602);

			// Each change sends every connection a new server frame.
			const titled = await command('title', '/server title  Chat Club ');
			expect(notice(titled.skipped)).toContain('Set the server\'s title.\n\nThis server\'s title, description and avatar, as clients show it:\n- **title** (set with `/server title`): Chat Club\n');
			expect((await serverFrame(watcher)).title).toBe('Chat Club');
			expect((await serverFrame(user)).title).toBe('Chat Club');
			await command('description', '/server description Talk about *clubs*.\nAll welcome.');
			const described = await serverFrame(watcher);
			expect(described).toMatchObject({ title: 'Chat Club', description: 'Talk about *clubs*.\nAll welcome.' });
			expect(described.capabilities).toContain('command');
			expect(notice((await command('show-set', '/server')).skipped)).toContain('- **description** (set with `/server description`):\n  > Talk about *clubs*.\n  > All welcome.');

			// An image becomes the avatar when its write finishes; it is kept under e/, never expiring.
			const audio = await command('audio', '/server avatar', [{ kind: 'upload' }]);
			expect((await put(audio.frame.result.embeds[0].write_url, webm())).status).toBe(415);
			const started = await command('avatar', '/server avatar', [{ kind: 'upload' }]);
			const write = started.frame.result.embeds[0].write_url as string;
			expect(write).toMatch(/^https:\/\/demo\.test\/w\/e\./);
			expect((await put(write, png(256, 256))).status).toBe(204);
			const avatar = (await serverFrame(watcher)).avatar as string;
			expect(avatar).toMatch(/^https:\/\/media\.test\/e\/[A-Za-z0-9_-]{22}$/);
			await until(user, (frame) => frame.method === 'server' && frame.params.avatar === avatar);
			const key = avatar.slice('https://media.test/'.length);
			expect((await media().head(key))?.httpMetadata).toMatchObject({ contentType: 'image/png', cacheControl: 'public, max-age=31536000, immutable' });
			expect(await runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ owner_id: string; purpose: string }>('SELECT owner_id, purpose FROM uploads WHERE upload_key = ?', key).one())).toEqual({ owner_id: '~server', purpose: 'server' });
			const late = await connect();
			expect((await late.next()).params).toMatchObject({ title: 'Chat Club', description: 'Talk about *clubs*.\nAll welcome.', avatar });
			late.close();

			// Stored values survive a restart and override the variables; clearing one falls back to its variable.
			await setVariables({ title: 'From Variable', description: 'Variable *description*.', avatar: 'https://example.com/icon.png' });
			await runInDurableObject(stub(), (instance) => { sqliteIn(instance).uploads.serverCache = null; });
			const restarted = await connect();
			expect((await restarted.next()).params).toMatchObject({ title: 'Chat Club', description: 'Talk about *clubs*.\nAll welcome.', avatar });
			restarted.close();
			const cleared = await command('clear-title', '/server title');
			expect(notice(cleared.skipped)).toContain('Cleared the server\'s title.\n\nThis server\'s title, description and avatar, as clients show it:\n- **title** (from `SERVER_TITLE`): From Variable\n');
			expect((await serverFrame(watcher)).title).toBe('From Variable');
			await command('clear-description', '/server description');
			expect((await serverFrame(watcher)).description).toBe('Variable *description*.');
			const unset = await command('clear-again', '/server title');
			expect(notice(unset.skipped)).toContain('The server\'s title was not set with `/server title`.');
			// Clearing the avatar deletes its image.
			const removed = await command('clear-avatar', '/server avatar');
			expect(removed.frame.result).toEqual({});
			expect(notice(removed.skipped)).toContain('Cleared the server\'s avatar.');
			expect(notice(removed.skipped)).toContain('- **avatar** (from `SERVER_AVATAR`): <https://example.com/icon.png>');
			expect((await serverFrame(watcher)).avatar).toBe('https://example.com/icon.png');
			await expect.poll(async () => await media().head(key)).toBeNull();
			expect(await runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM _meta WHERE key LIKE 'server:%'").one().count)).toBe(0);
		} finally {
			await setVariables(configured);
			admin.close(); watcher.close(); user.close();
		}
	});

	it('serves uploads itself, readable from any origin, only where it is its own media origin', async () => {
		const key = `e/c/${'0'.repeat(64)}.json`;
		await media().put(key, '{":x:":{"url":"https://demo.test/e/x"}}', { httpMetadata: { contentType: 'application/json', cacheControl: 'public, max-age=31536000, immutable' } });
		try {
			const own = { ...env, MEDIA_ORIGIN: 'https://demo.test' } as Env;
			const served = await fetchEntry(new Request(`https://demo.test/${key}`), own);
			expect(served.status).toBe(200);
			expect(served.headers.get('Access-Control-Allow-Origin')).toBe('*');
			expect(served.headers.get('Content-Type')).toBe('application/json');
			expect(served.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
			expect(await served.json()).toEqual({ ':x:': { url: 'https://demo.test/e/x' } });
			expect((await fetchEntry(new Request(`https://demo.test/${key}`, { method: 'HEAD' }), own)).status).toBe(200);
			expect((await fetchEntry(new Request(`https://demo.test/e/c/${'1'.repeat(64)}.json`), own)).status).toBe(404);
			expect((await fetchEntry(new Request(`https://demo.test/${key}`, { method: 'DELETE' }), own)).status).toBe(404);
			// Where the bucket's own domain serves them, the Worker does not.
			expect((await SELF.fetch(`https://demo.test/${key}`)).status).toBe(404);
		} finally { await media().delete(key); }
	});

	it('/purge disconnects a user and deletes their content and uploads', async () => {
		const userId = unique('spammer');
		const spammer = await signedIn(userId);
		const admin = await connect(null);
		await admin.next();
		expect((await request(admin, 'auth', 'auth', { scheme: 'token', token: ADMIN_TOKEN })).result.you.user_id).toBe('admin');
		try {
			const { frame } = await exchange(spammer, 'post', 'message', { body: { text: 'buy now', embeds: [{ kind: 'upload' }] } });
			expect((await put(frame.result.embeds[0].write_url, png())).status).toBe(204);
			const url = (await until(spammer, isMessage(frame.result.message_id))).frame.params.body.embeds[0].url;
			const purged = await exchange(admin, 'purge', 'command', { room_id: 'general', body: { text: `/purge @${userId}` } });
			expect(purged.frame.result).toEqual({});
			expect(purged.skipped.find((candidate) => candidate.params?.from?.user_id === '~private')!.params.body.text).toBe(`Purged \`${userId}\`: 1 message, 0 reaction sets, 1 upload.`);
			await expect.poll(() => spammer.closed()?.code).toBe(1008);
			await expect.poll(async () => await media().head(url.slice('https://media.test/'.length))).toBeNull();
			const history = await request(admin, 'history', 'history', { room_id: 'general', limit: 50 });
			expect(JSON.stringify(history.result)).not.toContain(userId);
			// Purged again, it is only announced again: nothing is logged under it since.
			const again = await exchange(admin, 'again', 'command', { room_id: 'general', body: { text: `/purge ${userId}` } });
			expect(again.frame.result).toEqual({});
			expect(again.skipped.find((candidate) => candidate.params?.from?.user_id === '~private')!.params.body.text).toBe(`Purged \`${userId}\` already: told every connection again.`);
			expect((await request(admin, 'self', 'command', { room_id: 'general', body: { text: '/purge admin' } })).error.code).toBe(-32001);
		} finally { spammer.close(); admin.close(); }
	});
});
