import { describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_CLIENT_URL, DEFAULT_LIMITS, isAllowedOrigin, loadConfig } from '../src/config';
import { ACCOUNT_USAGE_POLICY, DEFAULT_FEATURES, MAX_GLOBAL_FRAMES_PER_MINUTE, MAX_TEXT_BYTES, PLAN } from '../src/budget';
import { PRICES } from '../src/pricing';
import { FREE_PLAN } from '../src/plans/free';
import { PAID_PLAN } from '../src/plans/paid';
import { canonicalizeIp, extractClientIp, hashIpKey, hashIpv6PrefixKey } from '../src/ip';
import { withStore } from './helpers/store';
import { StoreError } from '../src/store';
import { apronLink, DEFAULT_PARSE_OPTIONS, FrameError, parseFrame } from '../src/protocol';

// Independent boundary cases from the implementation specification.
const HOST = 'server.apron.chat';
describe('trusted IP boundaries', () => {
	it('keeps compact rate-limit keys stable', async () => {
		// Pin the persisted format so a refactor cannot silently reset IP quotas.
		// Grouping is covered by the canonical keys below, which is all it hashes.
		expect(await hashIpKey(canonicalizeIp('192.0.2.10')!)).toBe('zBXK6QD6CozD5FPoI5CPlQ');
	});
	it('joins dotted and hexadecimal IPv4-mapped IPv6 with IPv4', () => {
		const key = canonicalizeIp('192.0.2.10')?.key;
		expect(canonicalizeIp('::ffff:192.0.2.10')?.key).toBe(key);
		expect(canonicalizeIp('0:0:0:0:0:ffff:c000:020a')?.key).toBe(key);
		expect(canonicalizeIp('2001:db8:1:2::1')?.key).toBe(canonicalizeIp('2001:0db8:0001:0002:abcd::5')?.key);
		// Grouped by /56: another /64 of it shares the key, another /56 does not.
		expect(canonicalizeIp('2001:db8:1:ff::1')?.key).toBe(canonicalizeIp('2001:db8:1:2::1')?.key);
		expect(canonicalizeIp('2001:db8:1:102::1')?.key).not.toBe(canonicalizeIp('2001:db8:1:2::1')?.key);
		expect(canonicalizeIp('2001:db8:1:2::1')?.key).toBe('v6:2001:db8:1::/56');
		expect(canonicalizeIp('2001:db8:1:abcd::1')?.key).toBe('v6:2001:db8:1:ab00::/56');
	});
	it('groups native IPv6 by /48 for the shared limit, and leaves IPv4 to its address limit', async () => {
		const site = await hashIpv6PrefixKey(canonicalizeIp('2001:db8:1:2::1')!);
		expect(site).not.toBeNull();
		expect(await hashIpv6PrefixKey(canonicalizeIp('2001:db8:1:ffff:abcd::5')!)).toBe(site);
		expect(await hashIpv6PrefixKey(canonicalizeIp('2001:db8:2:2::1')!)).not.toBe(site);
		expect(await hashIpv6PrefixKey(canonicalizeIp('192.0.2.10')!)).toBeNull();
		expect(await hashIpv6PrefixKey(canonicalizeIp('::ffff:192.0.2.10')!)).toBeNull();
	});
	it('does not let an unrelated IPv6 header change a real IPv4 principal', () => {
		const headers = new Headers({ 'CF-Connecting-IP': '192.0.2.10', 'CF-Connecting-IPv6': '2001:db8::1' });
		expect(extractClientIp(headers, HOST)?.key).toBe(canonicalizeIp('192.0.2.10')?.key);
	});
	it('uses the real IPv6 address for pseudo IPv4 and fails without it', () => {
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '240.1.2.3' }), HOST)).toBeNull();
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '240.1.2.3', 'CF-Connecting-IPv6': '2001:db8::1' }), HOST)?.key)
			.toBe(canonicalizeIp('2001:db8::2')?.key);
	});
	it('rejects absent metadata and the cross-zone Worker sentinel', () => {
		expect(extractClientIp(new Headers({ 'X-Forwarded-For': '192.0.2.1' }), HOST)).toBeNull();
		expect(extractClientIp(new Headers({ 'CF-Connecting-IPv6': '2001:db8::1' }), HOST)).toBeNull();
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '2a06:98c0:3600::103' }), HOST)).toBeNull();
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '2a06:98c0:3600:0:0:0:0:103' }), HOST)).toBeNull();
	});
	it('keys a cross-zone Worker by its zone, and only at the address all Workers share', async () => {
		const worker = extractClientIp(new Headers({ 'CF-Connecting-IP': '2a06:98c0:3600::103', 'CF-Worker': 'Bots.Example.workers.dev' }), 'server.apron.chat');
		expect(worker).toEqual({ kind: 'worker', key: 'worker:bots.example.workers.dev' });
		// Any spelling of the address, and the Pseudo IPv4 form, are the same Worker.
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '2a06:98c0:3600:0::103', 'CF-Worker': 'bots.example.workers.dev' }), 'server.apron.chat')?.key).toBe(worker!.key);
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '240.1.2.3', 'CF-Connecting-IPv6': '2a06:98c0:3600::103', 'CF-Worker': 'bots.example.workers.dev' }), 'server.apron.chat')?.key).toBe(worker!.key);
		// The key is not an address's, and has no IPv6 /48.
		expect(await hashIpKey(worker!)).not.toBe(await hashIpKey(canonicalizeIp('2a06:98c0:3600::103')!));
		expect(await hashIpv6PrefixKey(worker!)).toBeNull();
		// A same-zone subrequest, whose address the Worker chooses, is not one, and is no direct client either.
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '192.0.2.1', 'CF-Worker': 'example.test' }), 'server.apron.chat')).toBeNull();
		// Nor is the shared address without a zone, or with one that is not a hostname.
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '2a06:98c0:3600::103' }), 'server.apron.chat')).toBeNull();
		for (const zone of ['', 'localhost', 'a b.example', 'example.com:443', '-x.example', `${'a'.repeat(64)}.example`]) {
			expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '2a06:98c0:3600::103', 'CF-Worker': zone }), 'server.apron.chat')).toBeNull();
		}
		// Nor is a Worker in the server's own zone, which may choose the shared address itself.
		for (const zone of ['apron.chat', 'server.apron.chat', 'APRON.chat']) {
			expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '2a06:98c0:3600::103', 'CF-Worker': zone }), 'server.apron.chat')).toBeNull();
		}
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '2a06:98c0:3600::103', 'CF-Worker': 'chat' }), 'server.apron.chat')).toBeNull();
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '2a06:98c0:3600::103', 'CF-Worker': 'notapron.chat' }), 'server.apron.chat')?.key).toBe('worker:notapron.chat');
		// In local development a Worker's subrequest comes from a loopback address, with Wrangler's zone.
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '127.0.0.1', 'CF-Worker': 'apron-dev.example.com' }), '127.0.0.1')?.key).toBe('worker:apron-dev.example.com');
		expect(extractClientIp(new Headers({ 'CF-Connecting-IP': '::1', 'CF-Worker': 'apron-dev.example.com' }), 'localhost')?.key).toBe('worker:apron-dev.example.com');
	});
});

describe('frame policy boundaries', () => {
	it('counts JSON depth by nested containers', () => {
		const options = { ...DEFAULT_PARSE_OPTIONS, maxJsonDepth: 2 };
		expect(parseFrame(JSON.stringify({ id: 'a', method: 'auth', params: { scheme: 'guest' } }), options).request.id).toBe('a');
		expect(() => parseFrame(JSON.stringify({ id: 'a', method: 'auth', params: { nested: {} } }), options)).toThrow(FrameError);
	});
	it('preserves identifiable IDs on structural policy errors', () => {
		try {
			parseFrame(JSON.stringify({ id: 'bounded', method: 'message', params: { a: 1, b: 2 } }), {
				...DEFAULT_PARSE_OPTIONS, maxJsonNodes: 4
			});
			expect.unreachable('expected structural rejection');
		} catch (error) {
			expect(error).toBeInstanceOf(FrameError);
			expect((error as FrameError).id).toBe('bounded');
		}
	});
	it('bounds raw UTF-8 bytes before parsing and rejects binary', () => {
		expect(() => parseFrame('"' + 'é'.repeat(DEFAULT_LIMITS.maxFrameBytes / 2) + '"')).toThrow(FrameError);
		expect(() => parseFrame(new ArrayBuffer(0))).toThrow(expect.objectContaining({ closeCode: 1003 }));
	});
	it('marks failures of notification-only methods as notifications, whatever their id (server policy; §1.1 lists them)', () => {
		const failure = (raw: string) => {
			try {
				parseFrame(raw, { ...DEFAULT_PARSE_OPTIONS, maxJsonDepth: 3 });
			} catch (error) {
				return error as FrameError;
			}
			throw new Error(`expected ${raw} to fail`);
		};
		for (const method of ['ping', 'activity']) {
			expect(failure(`{"id":"a","method":"${method}","params":"x"}`).notification, method).toBe(true);
			expect(failure(`{"id":"a","method":"${method}","params":{"a":{"b":{"c":{}}}}}`).notification, method).toBe(true);
			expect(failure(`{"id":7,"method":"${method}"}`).notification, method).toBe(true);
		}
		// A client's status is a request (§4.5): its failures are answered.
		expect(failure('{"id":"a","method":"status","params":"x"}').notification).toBe(false);
		expect(failure('{"method":"status","params":"x"}').notification).toBe(true);
		// Requests are answered; so is an invalid envelope, with or without an id.
		expect(failure('{"id":"a","method":"me","params":"x"}').notification).toBe(false);
		expect(failure('{"method":"me","params":"x"}').notification).toBe(true);
		expect(failure('{"id":7,"method":"me"}').notification).toBe(false);
		expect(failure('{"params":{}}').notification).toBe(false);
	});
	it('accepts empty string IDs without treating unknown fields as operations', () => {
		expect(parseFrame('{"id":"","method":"auth","params":{},"ignored":42}').request.id).toBe('');
		// Frames omit `jsonrpc` (§1); one that carries it is an unknown key, ignored.
		expect(parseFrame('{"jsonrpc":"1.0","id":"a","method":"auth"}').request).toEqual({ method: 'auth', params: {}, id: 'a' });
		expect(parseFrame('{"method":"unknown"}').request.id).toBeUndefined();
	});
});

describe('links (Appendix A.4)', () => {
	it('puts the server first in the fragment, leaving the URL readable and encoding the rest', () => {
		expect(apronLink('wss://chat.example/ws', { token: 'apron_invite_x-1' })).toBe('https://link.apron.chat/#server=wss://chat.example/ws&token=apron_invite_x-1');
		expect(apronLink('wss://chat.example/a b?c=d&e+f#g', { "it's": '100%' })).toBe('https://link.apron.chat/#server=wss://chat.example/a%20b%3Fc%3Dd%26e%2Bf%23g&it%27s=100%25');
		// Another page, a deployment's CLIENT_URL, takes the same fragment.
		expect(apronLink('wss://chat.example/', {}, 'https://web.example/app/')).toBe('https://web.example/app/#server=wss://chat.example/');
	});
});

describe('configuration policy boundaries', () => {
	const base = {
		NODE_ENV: 'test',
	} as Parameters<typeof loadConfig>[0];

	function config(extra: Record<string, string> = {}, overrides: Partial<typeof DEFAULT_LIMITS> = {}) {
		return loadConfig({ ...base, ...extra } as Parameters<typeof loadConfig>[0], overrides);
	}

	it('turns passkeys off with AUTH_PASSKEY, the passkey page with them, and lets external sign-in go on without either', () => {
		expect(config()).toMatchObject({ passkeys: true, passkeyPage: true });
		const off = config({ AUTH_PASSKEY: 'false' });
		expect(off).toMatchObject({ passkeys: false, passkeyPage: false, rpOrigins: [] });
		expect(() => config({ AUTH_PASSKEY: 'false', AUTH_PASSKEY_PAGE: 'true' })).toThrow('AUTH_PASSKEY_PAGE needs AUTH_PASSKEY');
		expect(() => config({ AUTH_PASSKEY: 'false', AUTH_EXTERNAL: 'true' })).toThrow('AUTH_EXTERNAL needs a way to sign in on its page: AUTH_PASSKEY_PAGE, AUTH_SIWE or AUTH_BLUESKY');
		expect(config({ AUTH_PASSKEY: 'false', AUTH_EXTERNAL: 'true', AUTH_SIWE: 'true' })).toMatchObject({ passkeys: false, externalSignIn: true, siweSignIn: true });
		// A WalletConnect project ID: Reown's, 32 lowercase hex digits.
		expect(config({ AUTH_EXTERNAL: 'true', AUTH_SIWE: 'true', AUTH_SIWE_WALLETCONNECT_PROJECT_ID: '0123456789abcdef0123456789abcdef' }).walletConnectProjectId).toBe('0123456789abcdef0123456789abcdef');
		expect(config({ AUTH_SIWE_WALLETCONNECT_PROJECT_ID: '' }).walletConnectProjectId).toBeUndefined();
		for (const bad of ['0123456789ABCDEF0123456789ABCDEF', '0123456789abcdef', 'https://relay.walletconnect.org']) {
			expect(() => config({ AUTH_SIWE_WALLETCONNECT_PROJECT_ID: bad })).toThrow('AUTH_SIWE_WALLETCONNECT_PROJECT_ID must be a WalletConnect project ID: 32 lowercase hex digits');
		}
		// Without passkeys, ALLOWED_ORIGINS * needs no passkey origins.
		expect(config({ AUTH_PASSKEY: 'false', ALLOWED_ORIGINS: '*' }).rpOrigins).toEqual([]);
	});

	it('refuses a sign-in variable under its old name, naming the new one', () => {
		expect(() => config({ EXTERNAL_SIGN_IN: 'true' })).toThrow('EXTERNAL_SIGN_IN is now AUTH_EXTERNAL (docs/configuration.md)');
		expect(() => config({ RP_ID: 'chat.example' })).toThrow('RP_ID is now AUTH_PASSKEY_RP_ID');
		expect(() => config({ ETH_RPC_URL: 'https://rpc.example' })).toThrow('ETH_RPC_URL is now AUTH_SIWE_ETH_RPC_URL');
	});

	it('keeps the passkey page from signalling unknown passkeys unless AUTH_PASSKEY_SIGNAL_UNKNOWN is true', () => {
		expect(config().signalUnknownPasskeys).toBe(false);
		expect(config({ AUTH_PASSKEY_SIGNAL_UNKNOWN: 'true' }).signalUnknownPasskeys).toBe(true);
	});

	it('bounds each mirror\'s new messages at 600 a minute unless REMOTE_MIRROR_MESSAGES says otherwise, 0 for none', () => {
		expect(config().remoteMirrorMessages).toBe(600);
		expect(config({ REMOTE_MIRROR_MESSAGES: '' }).remoteMirrorMessages).toBe(600);
		expect(config({ REMOTE_MIRROR_MESSAGES: '0' }).remoteMirrorMessages).toBe(0);
		expect(config({ REMOTE_MIRROR_MESSAGES: '120' }).remoteMirrorMessages).toBe(120);
		for (const bad of ['-1', '1.5', 'lots', '1000001']) expect(() => config({ REMOTE_MIRROR_MESSAGES: bad })).toThrow('REMOTE_MIRROR_MESSAGES must be 0 to 1000000');
	});

	it('holds each server to 10000 remote users and each link to 60 new ones a minute, unless REMOTE_USERS and REMOTE_NEW_USERS say otherwise', () => {
		expect(config()).toMatchObject({ remoteUsers: 10_000, remoteNewUsers: 60 });
		expect(config({ REMOTE_USERS: '', REMOTE_NEW_USERS: '' })).toMatchObject({ remoteUsers: 10_000, remoteNewUsers: 60 });
		expect(config({ REMOTE_USERS: '50', REMOTE_NEW_USERS: '0' })).toMatchObject({ remoteUsers: 50, remoteNewUsers: 0 });
		for (const bad of ['-1', '1.5', 'lots', '1000001']) {
			expect(() => config({ REMOTE_USERS: bad })).toThrow('REMOTE_USERS must be 0 to 1000000');
			expect(() => config({ REMOTE_NEW_USERS: bad })).toThrow('REMOTE_NEW_USERS must be 0 to 1000000');
		}
	});

	it('keeps history by count, by age or both, but not by neither, and only the retention bounds take 0', () => {
		expect(config().limits).toMatchObject({ historyHotRecords: 5_000, historyMaxAgeSeconds: 0, historyD1Records: 100_000, historyColdRecords: 0 });
		expect(config({ LIMIT_HISTORY_D1_RECORDS: '0' }).limits.historyD1Records).toBe(0);
		expect(() => config({ LIMIT_HISTORY_D1_RECORDS: '100001' })).toThrow('historyD1Records exceeds the calibrated bound');
		expect(config({ LIMIT_HISTORY_COLD_RECORDS: '1000000' }).limits.historyColdRecords).toBe(1_000_000);
		expect(() => config({ LIMIT_HISTORY_COLD_RECORDS: '-1' })).toThrow('historyColdRecords must be a non-negative safe integer');
		expect(config().limits.cleanupThresholdPercent).toBe(80);
		expect(config({ LIMIT_CLEANUP_THRESHOLD_PERCENT: '100' }).limits.cleanupThresholdPercent).toBe(100);
		expect(() => config({ LIMIT_CLEANUP_THRESHOLD_PERCENT: '101' })).toThrow('cleanupThresholdPercent is a share of the limits, at most 100');
		expect(() => config({ LIMIT_CLEANUP_THRESHOLD_PERCENT: '0' })).toThrow(ConfigError);
		expect(config({ LIMIT_HISTORY_HOT_RECORDS: '0', LIMIT_HISTORY_MAX_AGE_SECONDS: '604800' }).limits).toMatchObject({ historyHotRecords: 0, historyMaxAgeSeconds: 604_800 });
		expect(() => config({ LIMIT_HISTORY_HOT_RECORDS: '0' })).toThrow('historyHotRecords or historyMaxAgeSeconds must be set');
		expect(() => config({ LIMIT_HISTORY_HOT_RECORDS: '50001' })).toThrow(ConfigError);
		// A count and an age ceiling together: whichever expires a record first.
		expect(config({ LIMIT_HISTORY_MAX_AGE_SECONDS: '86400' }).limits).toMatchObject({ historyHotRecords: 5_000, historyMaxAgeSeconds: 86_400 });
		expect(() => config({ LIMIT_HISTORY_MAX_AGE_SECONDS: '-1' })).toThrow('historyMaxAgeSeconds must be a non-negative safe integer');
		// The count's largest snapshots must fit under the watermark that resumes posting, so cleanup there relieves it.
		expect(() => config({ LIMIT_HISTORY_HOT_RECORDS: '20000' })).toThrow('historyHotRecords of the largest snapshots must fit under databaseResumeLowWaterBytes');
		expect(config({ LIMIT_HISTORY_HOT_RECORDS: '13000' }).limits.historyHotRecords).toBe(13_000);
		expect(config({ LIMIT_HISTORY_HOT_RECORDS: '0', LIMIT_HISTORY_MAX_AGE_SECONDS: '3600', LIMIT_CLEANUP_INTERVAL_SECONDS: '3600' }).limits.historyMaxAgeSeconds).toBe(3_600);
		expect(() => config({ LIMIT_HISTORY_HOT_RECORDS: '0', LIMIT_HISTORY_MAX_AGE_SECONDS: '3600' })).toThrow('historyMaxAgeSeconds must be at least one cleanup interval');
	});

	it.each([
		[{}, { keep: 14, privateRooms: true }],
		[{ BACKUP_EVERY: '' }, { keep: 14, privateRooms: true }],
		[{ BACKUP_EVERY: '6h', BACKUP_KEEP: '3', BACKUP_PRIVATE_ROOMS: 'false' }, { everySeconds: 21_600, keep: 3, privateRooms: false }],
		[{ BACKUP_EVERY: '45s', BACKUP_KEEP: '1000' }, { everySeconds: 45, keep: 1000, privateRooms: true }],
		[{ BACKUP_EVERY: '30m' }, { everySeconds: 1_800, keep: 14, privateRooms: true }],
		[{ BACKUP_EVERY: '1d', BACKUP_PRIVATE_ROOMS: 'true' }, { everySeconds: 86_400, keep: 14, privateRooms: true }],
	])('reads backup vars %j as %j (on demand, 14 kept, private rooms in, by default)', (vars, backups) => {
		expect(config(vars).backups).toEqual(backups);
	});

	it.each([
		[{ BACKUP_EVERY: '1 week' }, /BACKUP_EVERY must be a duration/],
		[{ BACKUP_EVERY: '0h' }, /BACKUP_EVERY must be a duration/],
		[{ BACKUP_KEEP: '0' }, /BACKUP_KEEP must be a whole number from 1 to 1000/],
		[{ BACKUP_KEEP: '1001' }, /BACKUP_KEEP must be a whole number from 1 to 1000/],
		[{ BACKUP_KEEP: 'many' }, /BACKUP_KEEP/],
		[{ BACKUP_PRIVATE_ROOMS: 'no' }, /BACKUP_PRIVATE_ROOMS must be true or false/],
	])('refuses backup vars %j, naming the var', (vars, message) => {
		expect(() => config(vars)).toThrow(ConfigError);
		expect(() => config(vars)).toThrow(message);
	});

	it('takes limits only as LIMIT_<NAME>, and refuses old and unprefixed names with the current one', () => {
		expect(config({ LIMIT_HISTORY_MAX_PAGE_SIZE: '49' }).limits.historyMaxPageSize).toBe(49);
		// Earlier versions also took a bare or camelCase name: refused, not ignored.
		expect(() => config({ HISTORY_MAX_PAGE_SIZE: '48' })).toThrow('HISTORY_MAX_PAGE_SIZE must be set as LIMIT_HISTORY_MAX_PAGE_SIZE');
		expect(() => config({ historyMaxPageSize: '47' })).toThrow('historyMaxPageSize must be set as LIMIT_HISTORY_MAX_PAGE_SIZE');
		// A renamed limit names its new name, by any spelling it had.
		for (const [old, renamed] of [
			['LIMIT_HISTORY_MAX_LIMIT', 'LIMIT_HISTORY_MAX_PAGE_SIZE'],
			['LIMIT_RETENTION_RECORDS', 'LIMIT_HISTORY_HOT_RECORDS'],
			['LIMIT_THREAD_LIMIT', 'LIMIT_THREADS'],
			['LIMIT_PRIVATE_ROOM_LIMIT', 'LIMIT_PRIVATE_ROOMS'],
			['ROOM_METADATA_LIMIT', 'LIMIT_ROOM_METADATA_BYTES'],
			['ROOM_METADATA_TOTAL_LIMIT', 'LIMIT_ROOM_METADATA_TOTAL_BYTES'],
			['LIMIT_ANONYMOUS_POSTS_PER_MINUTE', 'LIMIT_GUEST_POSTS_PER_MINUTE'],
			['anonymousPostsPerMinute', 'LIMIT_GUEST_POSTS_PER_MINUTE'],
		]) expect(() => config({ [old]: '10' })).toThrow(`${old} was renamed to ${renamed}`);
		// Empty is unset, for an old or bare name as for a LIMIT_ one.
		expect(config({ ROOM_METADATA_LIMIT: '', HISTORY_MAX_PAGE_SIZE: '', LIMIT_HISTORY_MAX_PAGE_SIZE: '' }).limits.historyMaxPageSize).toBe(DEFAULT_LIMITS.historyMaxPageSize);
	});

	it('takes ADMISSION as a switch, on by default, and refuses the old ADMISSION_OFF', () => {
		expect(config().admission).toBe(true);
		expect(config({ ADMISSION: 'false' }).admission).toBe(false);
		expect(() => config({ ADMISSION: 'off' })).toThrow('ADMISSION must be true or false');
		expect(() => config({ ADMISSION_OFF: 'true' } as Record<string, string>)).toThrow('ADMISSION_OFF was renamed to ADMISSION');
	});

	it('parses an environment object once, and overrides or another object again', () => {
		const env = { ...base, LIMIT_HISTORY_MAX_PAGE_SIZE: '49' } as Parameters<typeof loadConfig>[0];
		const first = loadConfig(env);
		expect(loadConfig(env)).toBe(first);
		expect(loadConfig({ ...env })).not.toBe(first);
		expect(loadConfig({ ...env }).limits.historyMaxPageSize).toBe(49);
		const overridden = loadConfig(env, { historyMaxPageSize: 48 });
		expect(overridden).not.toBe(first);
		expect(overridden.limits.historyMaxPageSize).toBe(48);
		expect(loadConfig(env)).toBe(first);
	});

	it('refuses a LIMIT_ or LIVE_TEXT_ override that names no limit, so a misspelling cannot pass silently', () => {
		expect(() => config({ LIMIT_HISTORY_MAX_LIMT: '49' })).toThrow(ConfigError);
		expect(() => config({ LIVE_TEXT_MAX_SECOND: '2' })).toThrow(ConfigError);
	});

	it('takes room field sizes from the wrangler vars, within one frame and the calibrated total', () => {
		expect(config().limits).toMatchObject({ roomMetadataBytes: 8 * 1024, roomMetadataMinBytes: 1024, roomMetadataTotalBytes: 256 * 1024 });
		expect(config({ LIMIT_ROOM_METADATA_BYTES: '4096', LIMIT_ROOM_METADATA_MIN_BYTES: '512', LIMIT_ROOM_METADATA_TOTAL_BYTES: '65536' }).limits)
			.toMatchObject({ roomMetadataBytes: 4096, roomMetadataMinBytes: 512, roomMetadataTotalBytes: 65536 });
		// A room's fields stay within the calibrated 16 KiB and one frame.
		expect(() => config({ LIMIT_ROOM_METADATA_BYTES: '16385', LIMIT_ROOM_METADATA_TOTAL_BYTES: '65536' })).toThrow(/metadata or cleanup/);
		expect(() => config({ LIMIT_ROOM_METADATA_BYTES: '16384', LIMIT_MAX_FRAME_BYTES: '16384', LIMIT_MAX_SNAPSHOT_BYTES: '8192', LIMIT_MAX_TEXT_BYTES: '4096' })).toThrow(/fit one frame/);
		// The minimum is at most a room's limit; the total holds one full room past it, and at most 256 KiB.
		expect(() => config({ LIMIT_ROOM_METADATA_MIN_BYTES: '8193' })).toThrow(/roomMetadataMinBytes/);
		expect(config({ LIMIT_ROOM_METADATA_TOTAL_BYTES: '7168' }).limits.roomMetadataTotalBytes).toBe(7168);
		expect(() => config({ LIMIT_ROOM_METADATA_TOTAL_BYTES: '7167' })).toThrow(/roomMetadataTotalBytes/);
		expect(() => config({ LIMIT_ROOM_METADATA_TOTAL_BYTES: String(256 * 1024 + 1) })).toThrow(/roomMetadataTotalBytes/);
	});

	it('takes the thread limit (LIMIT_THREADS) from the wrangler vars, bounded by the room listing it sizes rather than a fixed ceiling', () => {
		expect(config().limits.threads).toBe(DEFAULT_LIMITS.threads);
		expect(config({ LIMIT_THREADS: '250', LIMIT_THREADS_PER_USER: '50' }).limits).toMatchObject({ threads: 250, threadsPerUser: 50 });
		// At the default room metadata limits a worst-case listing, the caller's
		// private rooms, the lobby rooms and the joined rooms read by id included, fits up to 509 threads.
		expect(config({ LIMIT_THREADS: '509' }).limits.threads).toBe(509);
		expect(() => config({ LIMIT_THREADS: '510' })).toThrow(/threads \(the thread limit\) is too large for a room listing/);
		// Smaller room fields leave a listing room for more threads.
		expect(config({ LIMIT_THREADS: '1000', LIMIT_ROOM_METADATA_BYTES: '512', LIMIT_ROOM_METADATA_MIN_BYTES: '128', LIMIT_ROOM_METADATA_TOTAL_BYTES: '65536' }).limits.threads).toBe(1000);
		expect(() => config({ LIMIT_THREADS_PER_USER: String(DEFAULT_LIMITS.threads + 1) })).toThrow(/threadsPerUser must be between 1 and the thread limit/);
	});

	it('takes an optional APRON_ADMIN_TOKEN that is long, token-safe, and not a bot token', () => {
		expect(config().adminToken).toBeUndefined();
		expect(config({ APRON_ADMIN_TOKEN: '' }).adminToken).toBeUndefined();
		expect(config({ APRON_ADMIN_TOKEN: 'demo-token-0123456789abcdef' }).adminToken).toBe('demo-token-0123456789abcdef');
		expect(() => config({ APRON_ADMIN_TOKEN: 'too-short' })).toThrow(ConfigError);
		expect(() => config({ APRON_ADMIN_TOKEN: 'has spaces in it 0123456789' })).toThrow(ConfigError);
		expect(() => config({ APRON_ADMIN_TOKEN: 'apron_bot_0123456789abcdefghij' })).toThrow(ConfigError);
		expect(() => config({ APRON_ADMIN_TOKEN: 'apron_join_0123456789abcdefghij' })).toThrow(ConfigError);
		expect(() => config({ APRON_ADMIN_TOKEN: 'apron_device_0123456789abcdefghij' })).toThrow(ConfigError);
	});

	it('takes the server frame\'s title, description and avatar (§3.1) from SERVER_*, with none by default', () => {
		// Unset, none of them; AUTH_PASSKEY_RP_NAME names the server only to WebAuthn.
		expect(config().server).toEqual({});
		expect(config({ AUTH_PASSKEY_RP_NAME: 'Chat Club' }).server).toEqual({});
		expect(config({ AUTH_PASSKEY_RP_NAME: 'Chat Club' }).rpName).toBe('Chat Club');
		expect(config({
			SERVER_TITLE: ' Chat Club ', SERVER_DESCRIPTION: 'Talk about *clubs*.\nAll welcome.', SERVER_AVATAR: 'https://chat.example/icon.png',
		}).server).toEqual({ title: 'Chat Club', description: 'Talk about *clubs*.\nAll welcome.', avatar: 'https://chat.example/icon.png' });
		// Empty leaves a field out.
		expect(config({ SERVER_TITLE: '', SERVER_DESCRIPTION: '' }).server).toEqual({});
		expect(config({ SERVER_DESCRIPTION: '   ' }).server).toEqual({});
		expect(config({ SERVER_AVATAR: 'data:image/png;base64,iVBORw0KGgo=' }).server.avatar).toBe('data:image/png;base64,iVBORw0KGgo=');
		expect(() => config({ SERVER_TITLE: 'x'.repeat(81) })).toThrow(ConfigError);
		expect(() => config({ SERVER_TITLE: 'two\nlines' })).toThrow(ConfigError);
		expect(() => config({ SERVER_DESCRIPTION: 'x'.repeat(501) })).toThrow(ConfigError);
		expect(() => config({ SERVER_AVATAR: 'http://chat.example/icon.png' })).toThrow(ConfigError);
		expect(() => config({ SERVER_AVATAR: 'data:image/svg+xml;base64,PHN2Zz4=' })).toThrow(ConfigError);
	});

	it('rejects unsafe payload, queue, history, and maintenance combinations', () => {
		expect(() => config({}, { historyMaxPageSize: 51 })).toThrow(ConfigError);
		expect(() => config({}, { maxTextBytes: MAX_TEXT_BYTES + 1 })).toThrow(ConfigError);
		expect(() => config({}, { pendingFramesPerConnection: 9 })).toThrow(ConfigError);
		expect(() => config({}, { pendingBytesPerConnection: DEFAULT_LIMITS.maxFrameBytes - 1 })).toThrow(ConfigError);
		expect(() => config({}, { historyMaxResponseBytes: DEFAULT_LIMITS.maxSnapshotBytes + 511 })).toThrow(ConfigError);
		expect(() => config({}, { maintenanceReadsPerDay: 8 })).toThrow(ConfigError);
		expect(() => config({}, { maintenanceWritesPerDay: 8 })).toThrow(ConfigError);
		expect(() => config({}, { maintenanceReadsPerDay: 543 })).toThrow(ConfigError);
		expect(() => config({}, { maintenanceWritesPerDay: 543 })).toThrow(ConfigError);
		expect(config({}, { maintenanceReadsPerDay: 544, maintenanceWritesPerDay: 544 }).limits.maintenanceReadsPerDay).toBe(544);
	});

	it('bounds reaction sets so a moved message fits one history response', () => {
		expect(config({ LIMIT_REACTION_USERS_PER_MESSAGE: '64', LIMIT_REACTION_EMOJIS_PER_USER: '16' }).limits.reactionUsersPerMessage).toBe(64);
		expect(() => config({}, { reactionUsersPerMessage: 65 })).toThrow(ConfigError);
		expect(() => config({}, { reactionEmojisPerUser: 17 })).toThrow(ConfigError);
		expect(() => config({}, { reactionUsersPerMessage: 64, historyMaxResponseBytes: 64 * 1024 })).toThrow(ConfigError);
	});

	it('rejects resource ceilings and per-scope counter inversions', () => {
		expect(() => config({}, { databaseHighWaterBytes: DEFAULT_LIMITS.databaseHighWaterBytes + 1 })).toThrow(ConfigError);
		expect(() => config({}, { framesPerConnectionMinute: 61, framesPerIpMinute: 60 })).toThrow(ConfigError);
		expect(() => config({}, { openConnections: 11, connectionsPerIp: 12 })).toThrow(ConfigError);
		expect(() => config({}, { registrationsPerDay: DEFAULT_LIMITS.registrationsPerDay + 1 })).toThrow(ConfigError);
	});

	it('takes feature switches from the plan unless ACTIVITY or GUEST_POSTING says otherwise', () => {
		expect(config().activityEnabled).toBe(DEFAULT_FEATURES.activity);
		expect(config().guestPosting).toBe(DEFAULT_FEATURES.guestPosting);
		expect(config({ ACTIVITY: '' }).activityEnabled).toBe(DEFAULT_FEATURES.activity);
		expect(config({ ACTIVITY: 'true' }).activityEnabled).toBe(true);
		expect(config({ ACTIVITY: 'FALSE' }).activityEnabled).toBe(false);
		expect(config({ GUEST_POSTING: 'true' }).guestPosting).toBe(true);
		expect(config({ GUEST_POSTING: 'false' }).guestPosting).toBe(false);
		expect(() => config({ ACTIVITY: 'maybe' })).toThrow(ConfigError);
		expect(() => config({ GUEST_POSTING: '1' })).toThrow(ConfigError);
	});

	it('takes ACCESS, public by default, with LOBBY_ROOM read only for a lobby, and guests who post there but never in private', () => {
		expect(config()).toMatchObject({ access: 'public', lobbyRooms: { defaultRoom: 'lobby', ids: ['lobby'] } });
		expect(config({ ACCESS: 'lobby', LOBBY_ROOM: 'front-door' })).toMatchObject({ access: 'lobby', lobbyRooms: { defaultRoom: 'front-door', ids: ['front-door'] }, guestPosting: true });
		expect(config({ ACCESS: 'lobby', GUEST_POSTING: 'false' }).guestPosting).toBe(false);
		expect(config({ ACCESS: 'private', GUEST_POSTING: 'true' })).toMatchObject({ access: 'private', guestPosting: false });
		expect(() => config({ ACCESS: 'secret' })).toThrow(/ACCESS must be public, lobby or private/);
		for (const room of ['general', 'private_1', '123', 'Lobby', 'a'.repeat(33)]) {
			expect(() => config({ ACCESS: 'lobby', LOBBY_ROOM: room }), room).toThrow(/LOBBY_ROOM/);
		}
		for (const access of ['public', 'private']) expect(config({ ACCESS: access, LOBBY_ROOM: 'general' }).lobbyRooms.ids, access).toEqual(['lobby']);
	});

	it('leaves dormancy and its deletes off unless DORMANT_ACCOUNT_DAYS and DELETE_AFTER_DORMANT_DAYS set them, in whole days', () => {
		expect(config()).toMatchObject({ dormantAccountDays: 0, deleteAfterDormantDays: 0 });
		expect(config({ DORMANT_ACCOUNT_DAYS: '', DELETE_AFTER_DORMANT_DAYS: '' })).toMatchObject({ dormantAccountDays: 0, deleteAfterDormantDays: 0 });
		expect(config({ DORMANT_ACCOUNT_DAYS: '30' })).toMatchObject({ dormantAccountDays: 30, deleteAfterDormantDays: 0 });
		expect(config({ DORMANT_ACCOUNT_DAYS: '30', DELETE_AFTER_DORMANT_DAYS: '0' }).deleteAfterDormantDays).toBe(0);
		expect(config({ DORMANT_ACCOUNT_DAYS: '30', DELETE_AFTER_DORMANT_DAYS: '365' }).deleteAfterDormantDays).toBe(365);
		for (const value of ['1.5', '-1', 'month', '3651']) expect(() => config({ DORMANT_ACCOUNT_DAYS: value })).toThrow(ConfigError);
		// Only dormant accounts are deleted.
		expect(() => config({ DELETE_AFTER_DORMANT_DAYS: '365' })).toThrow(/needs DORMANT_ACCOUNT_DAYS/);
	});

	it('never expires unused device tokens unless LIMIT_IDLE_ACCOUNT_SECONDS sets a day or more', () => {
		expect(config().limits.idleAccountSeconds).toBe(0);
		expect(config({ LIMIT_IDLE_ACCOUNT_SECONDS: '0' }).limits.idleAccountSeconds).toBe(0);
		expect(config({ LIMIT_IDLE_ACCOUNT_SECONDS: '86400' }).limits.idleAccountSeconds).toBe(86_400);
		expect(() => config({ LIMIT_IDLE_ACCOUNT_SECONDS: '3600' })).toThrow(/0 \(never\) or at least a day/);
	});

	it('takes presence from the plan unless PRESENCE says otherwise, and bounds status delays', () => {
		expect(config().presence).toBe(DEFAULT_FEATURES.presence);
		expect(config({ PRESENCE: '' }).presence).toBe(DEFAULT_FEATURES.presence);
		expect(config({ PRESENCE: 'false' }).presence).toBe(false);
		expect(config({ PRESENCE: 'TRUE' }).presence).toBe(true);
		// Anything but true or false is a configuration error.
		expect(() => config({ PRESENCE: 'full' })).toThrow(ConfigError);
		expect(() => config({ PRESENCE: 'connected' })).toThrow(ConfigError);
		expect(() => config({ PRESENCE: 'on' })).toThrow(ConfigError);
		expect(config({ LIMIT_STATUS_COALESCE_SECONDS: '10' }).limits.statusCoalesceSeconds).toBe(10);
		expect(() => config({}, { statusCoalesceSeconds: 61 })).toThrow(ConfigError);
		expect(() => config({}, { offlineGraceSeconds: 61 })).toThrow(ConfigError);
	});

	it('keeps the free plan as it was and valid, and the paid plan inside its allowances', () => {
		expect(FREE_PLAN.features).toEqual({ activity: false, guestPosting: false, presence: true, liveText: false });
		expect(PAID_PLAN.features.presence).toBe(true);
		expect(FREE_PLAN.limits).toMatchObject({ globalFramesPerMinute: 300, processedFramesPerDay: 100_000, globalPostsPerDay: 5_000, registrationsPerDay: 100, sqlWritesPerDay: 80_000, sqlReadsPerDay: 3_000_000 });
		expect(FREE_PLAN.account.daily.sqlRowsWritten).toBe(100_000);
		// The calibrated ceilings follow the selected plan, and Free fits under any.
		for (const plan of new Set([FREE_PLAN, PLAN])) expect(() => config({}, plan.limits)).not.toThrow();
		for (const plan of [FREE_PLAN, PAID_PLAN]) {
			const { daily, storedBytes } = plan.account;
			expect(plan.limits.databaseHardTargetBytes).toBeLessThan(storedBytes * ACCOUNT_USAGE_POLICY.stopRatio);
			// Worst-case billed Durable Object requests: processed frames and pings
			// from every open connection every pingSeconds, at 20 incoming WebSocket
			// messages a request, plus admissions and a cleanup alarm an hour.
			const messages = plan.limits.processedFramesPerDay + plan.limits.openConnections * Math.ceil(86_400 / plan.limits.pingSeconds);
			// Live text, where on: each text's write and its reads, at the daily cap.
			// Reads are bounded by the location's live-read share over a text's
			// longest life (as if read from one location).
			const live = plan.liveText && plan.features.liveText
				? plan.liveText.startsPerDay * (1 + plan.admission.liveReadsPerLocationMinute * plan.liveText.moderatorMaxSeconds / 60) : 0;
			const requests = messages / 20 + plan.limits.connectionAdmissionsPerDay + 24 + live;
			const cap = plan.account.billCap;
			if (!cap) {
				// A plan that fails closed fits each day inside its daily allowances.
				expect(plan.limits.sqlWritesPerDay).toBeLessThan(daily.sqlRowsWritten * ACCOUNT_USAGE_POLICY.stopRatio);
				expect(plan.limits.sqlReadsPerDay).toBeLessThan(daily.sqlRowsRead * ACCOUNT_USAGE_POLICY.stopRatio);
				expect(requests).toBeLessThan(daily.durableObjectRequests * ACCOUNT_USAGE_POLICY.stopRatio);
				continue;
			}
			// A plan that bills past its inclusions keeps a day at every ceiling,
			// priced as if the month's inclusions were spent, under the month's
			// bill cap; the day's cap stops such a day before it ends. Early in
			// a month the inclusions cover it. SQL rows, object requests (each
			// also an entry Worker request with its CPU) and one object awake
			// all day.
			const price = (field: 'sqlRowsWritten' | 'sqlRowsRead' | 'durableObjectRequests' | 'workerRequests' | 'workerCpuMs' | 'durableObjectDurationGbSeconds', used: number) => used * PRICES[field].usd / PRICES[field].unit;
			const worstDay = price('sqlRowsWritten', plan.limits.sqlWritesPerDay) + price('sqlRowsRead', plan.limits.sqlReadsPerDay)
				+ price('durableObjectRequests', requests) + price('workerRequests', plan.limits.connectionAdmissionsPerDay) + price('workerCpuMs', plan.limits.connectionAdmissionsPerDay * 2)
				+ price('durableObjectDurationGbSeconds', 86_400 * 0.125);
			expect(worstDay).toBeLessThan(cap.monthUsd);
			// And a front-page day (about 2 million rows written by connections
			// alone) fits the ceilings with room to spare.
			expect(plan.limits.foregroundWritesPerDay).toBeGreaterThan(2 * 2_000_000);
		}
	});

	it('marks the daily frame budget so the object closes every socket on it', async () => {
		await withStore('frame-budget-reason', { processedFramesPerDay: 10 }, (store, clock) => {
			store.admission.reserveFrames({ ipKey: 'frame-budget-ip', now: clock.value, count: 10 });
			let error: unknown;
			try { store.admission.reserveFrames({ ipKey: 'frame-budget-other-ip', now: clock.value, count: 1 }); }
			catch (caught) { error = caught; }
			expect(error).toBeInstanceOf(StoreError);
			expect((error as StoreError).data).toEqual({ reason: 'frame_budget' });
		});
	});
	it('bounds the server-wide frame minute', () => {
		expect(() => config({}, { globalFramesPerMinute: DEFAULT_LIMITS.framesPerIpMinute - 1 })).toThrow(ConfigError);
		expect(() => config({}, { globalFramesPerMinute: MAX_GLOBAL_FRAMES_PER_MINUTE + 1 })).toThrow(ConfigError);
		expect(config().limits.frameLease).toBe(10);
		expect(() => config({}, { frameLease: 21 })).toThrow(ConfigError);
		expect(() => config({}, { frameLease: 20, framesPerIpMinute: 39 })).toThrow(ConfigError);
	});

	it('bounds the guest-number block', () => {
		expect(config().limits.guestNumberBlock).toBe(10);
		expect(config({ LIMIT_GUEST_NUMBER_BLOCK: '1000' }).limits.guestNumberBlock).toBe(1_000);
		expect(config({}, { guestNumberBlock: 10_000 }).limits.guestNumberBlock).toBe(10_000);
		expect(() => config({}, { guestNumberBlock: 10_001 })).toThrow(ConfigError);
		expect(() => config({ LIMIT_GUEST_NUMBER_BLOCK: '0' })).toThrow(ConfigError);
	});

	it('allows arbitrary origins with an explicit passkey allowlist, and refuses others with an explicit origin list', () => {
		const open = config({ ALLOWED_ORIGINS: '*', AUTH_PASSKEY_RP_ORIGINS: 'https://web.apron.chat', AUTH_PASSKEY_RP_ID: 'apron.chat' });
		for (const origin of ['http://localhost:1234', 'http://127.0.0.1:9876', 'http://[::1]:3000', 'http://192.168.1.2:8080', 'https://custom.example', 'null', null]) {
			expect(isAllowedOrigin(open, origin)).toBe(true);
		}
		expect(open.rpOrigins).toEqual(['https://web.apron.chat']);
		expect(() => config({ ALLOWED_ORIGINS: '*', AUTH_PASSKEY_RP_ORIGINS: '*' })).toThrow(ConfigError);
		expect(() => config({ ALLOWED_ORIGINS: '*,http://localhost:5173', AUTH_PASSKEY_RP_ORIGINS: 'http://localhost:5173' })).toThrow(ConfigError);
		expect(() => config({ ALLOWED_ORIGINS: '' })).toThrow('ALLOWED_ORIGINS must contain exact HTTP(S) origins or a standalone *');
		const restricted = config({ ALLOWED_ORIGINS: 'http://localhost:5173,http://localhost:8787' });
		expect(restricted.rpOrigins).toEqual(['http://localhost:5173', 'http://localhost:8787']);
		expect(isAllowedOrigin(restricted, 'http://localhost:5173')).toBe(true);
		expect(isAllowedOrigin(restricted, null)).toBe(true);
		expect(isAllowedOrigin(restricted, 'https://custom.example')).toBe(false);
		expect(isAllowedOrigin(restricted, 'null')).toBe(false);
	});

	it('lets any origin connect by default, offering passkeys in the client only on origins it names', () => {
		// Outside development: any origin, and passkeys only through the passkey page.
		const unset = loadConfig({ AUTH_PASSKEY_RP_ID: 'chat.example' });
		expect(unset.allowedOrigins).toEqual(['*']);
		expect(unset.rpOrigins).toEqual([]);
		for (const origin of ['https://web.apron.chat', 'https://third-party.example', 'http://localhost:5173', 'null', null]) {
			expect(isAllowedOrigin(unset, origin)).toBe(true);
		}
		const rpId = { AUTH_PASSKEY_RP_ID: 'chat.example' };
		expect(loadConfig({ ...rpId, ALLOWED_ORIGINS: '*' }).rpOrigins).toEqual([]);
		// A strict list still offers them on its origins by default, or on none when told.
		expect(loadConfig({ ...rpId, ALLOWED_ORIGINS: 'https://chat.example' }).rpOrigins).toEqual(['https://chat.example']);
		expect(loadConfig({ ...rpId, ALLOWED_ORIGINS: 'https://chat.example', AUTH_PASSKEY_RP_ORIGINS: '' }).rpOrigins).toEqual([]);
		// Passkeys that could never run are a configuration error, not a quiet one: outside
		// development they need a real RP ID, and anywhere a page or client origins.
		expect(() => loadConfig({})).toThrow('AUTH_PASSKEY_RP_ID must be set outside development, to the server\'s host, or set AUTH_PASSKEY to false');
		expect(loadConfig({ AUTH_PASSKEY: 'false' }).rpOrigins).toEqual([]);
		expect(() => loadConfig({ ...rpId, AUTH_PASSKEY_PAGE: 'false' })).toThrow('AUTH_PASSKEY needs AUTH_PASSKEY_RP_ORIGINS or AUTH_PASSKEY_PAGE, or set AUTH_PASSKEY to false');
		expect(loadConfig({ ...rpId, AUTH_PASSKEY_PAGE: 'false', AUTH_PASSKEY_RP_ORIGINS: 'https://web.apron.chat' }).rpOrigins).toEqual(['https://web.apron.chat']);
		// Development and the tests: the local web client and wrangler dev.
		const local = ['http://localhost:5173', 'http://localhost:8787'];
		expect(config()).toMatchObject({ allowedOrigins: ['*'], rpOrigins: local });
		expect(config({ ALLOWED_ORIGINS: '*' }).rpOrigins).toEqual(local);
		expect(loadConfig({ ENVIRONMENT: 'development' })).toMatchObject({ allowedOrigins: ['*'], rpOrigins: local });
	});

	it('sends a browser opening the server to CLIENT_URL, link.apron.chat by default', () => {
		expect(DEFAULT_CLIENT_URL).toBe('https://link.apron.chat/');
		expect(loadConfig({ AUTH_PASSKEY_RP_ID: 'chat.example' }).clientUrl).toBe('https://link.apron.chat/');
		expect(config({ CLIENT_URL: 'https://web.apron.chat' }).clientUrl).toBe('https://web.apron.chat/');
		expect(config({ CLIENT_URL: ' https://web.example/app/?from=server ' }).clientUrl).toBe('https://web.example/app/?from=server');
		expect(config({ CLIENT_URL: 'http://localhost:5173/' }).clientUrl).toBe('http://localhost:5173/');
		expect(config({ CLIENT_URL: '' }).clientUrl).toBeUndefined();
		for (const bad of ['http://web.example/', 'https://web.example/#x', 'https://web.example/#', 'https://user:pass@web.example/', 'ftp://web.example/', 'web.example', '/app/']) {
			expect(() => config({ CLIENT_URL: bad })).toThrow('CLIENT_URL must be an https URL (http only on a loopback host) without user info or a fragment, or empty for none');
		}
	});

	it('bounds presence alarm rounding: at most a minute, the guests\' a multiple of the users\'', () => {
		expect(config().limits.presenceAlarmSeconds).toBe(DEFAULT_LIMITS.presenceAlarmSeconds);
		expect(config({ LIMIT_PRESENCE_ALARM_SECONDS: '30', LIMIT_GUEST_PRESENCE_ALARM_SECONDS: '60' }).limits.presenceAlarmSeconds).toBe(30);
		expect(() => config({ LIMIT_PRESENCE_ALARM_SECONDS: '61' })).toThrow(ConfigError);
		expect(() => config({ LIMIT_PRESENCE_ALARM_SECONDS: '25', LIMIT_GUEST_PRESENCE_ALARM_SECONDS: '60' })).toThrow(ConfigError);
	});

	it('requires the timeout for connections that never pinged to outlast the ping timeout', () => {
		const timeout = DEFAULT_LIMITS.pingTimeoutSeconds;
		expect(config().limits.unpingedTimeoutSeconds).toBe(900);
		expect(config({ LIMIT_UNPINGED_TIMEOUT_SECONDS: String(timeout) }).limits.unpingedTimeoutSeconds).toBe(timeout);
		expect(() => config({ LIMIT_UNPINGED_TIMEOUT_SECONDS: String(timeout - 1) })).toThrow(ConfigError);
	});


	it('reads the bill cap in dollars from BILL_CAP_DAY and BILL_CAP_MONTH', () => {
		const cap = ACCOUNT_USAGE_POLICY.billCap;
		if (!cap) return expect(config({ BILL_CAP_DAY: '1' }).billCap).toBeNull();
		expect(config().billCap).toEqual({ dayUsd: cap.dayUsd, monthUsd: cap.monthUsd });
		expect(config({ BILL_CAP_DAY: '0', BILL_CAP_MONTH: '12.50' }).billCap).toEqual({ dayUsd: 0, monthUsd: 12.5 });
		for (const value of ['-1', 'five', 'Infinity']) expect(() => config({ BILL_CAP_MONTH: value })).toThrow(ConfigError);
	});

	it('bounds queued frames by count and by bytes, holding at least two of the largest', () => {
		const { maxFrameBytes } = DEFAULT_LIMITS;
		expect(() => config({}, { pendingFramesPerConnection: 8, pendingBytesPerConnection: 4 * maxFrameBytes, openConnections: 100 })).not.toThrow();
		expect(() => config({}, { pendingBytesPerConnection: 2 * maxFrameBytes - 1, openConnections: 100 })).toThrow(ConfigError);
		// Every connection's queue together within the memory allocation.
		expect(DEFAULT_LIMITS.openConnections * DEFAULT_LIMITS.pendingBytesPerConnection).toBeLessThanOrEqual(32 * 1024 * 1024);
	});

	it('lets an address sign in every connection it may hold', () => {
		expect(DEFAULT_LIMITS.authAttemptsPerIpMinute).toBeGreaterThanOrEqual(DEFAULT_LIMITS.connectionsPerIp);
		expect(() => config({}, { authAttemptsPerIpMinute: DEFAULT_LIMITS.connectionsPerIp - 1 })).toThrow(ConfigError);
	});

	it('turns the attack pause off only with ATTACK_PAUSE=false', () => {
		expect(config().attackPause).toBe(true);
		expect(config({ ATTACK_PAUSE: 'false' }).attackPause).toBe(false);
		expect(() => config({ ATTACK_PAUSE: 'off' })).toThrow(ConfigError);
	});

	it('requires exact origins and bounds the browser display name', () => {
		expect(() => config({
			ALLOWED_ORIGINS: 'https://chat.example.test/',
			AUTH_PASSKEY_RP_ORIGINS: 'https://chat.example.test/',
			AUTH_PASSKEY_RP_ID: 'example.test',
		})).toThrow(ConfigError);
		expect(() => config({
			ALLOWED_ORIGINS: 'https://chat.example.test',
			AUTH_PASSKEY_RP_ORIGINS: 'https://other.example.test',
			AUTH_PASSKEY_RP_ID: 'example.test',
		})).toThrow(ConfigError);
		expect(() => config({ AUTH_PASSKEY_RP_NAME: 'x'.repeat(DEFAULT_LIMITS.maxNameCodePoints + 1) })).toThrow(ConfigError);
	});

	it('accepts passkey origins outside AUTH_PASSKEY_RP_ID as related origins', () => {
		// A self-hosted server whose RP ID is its own host, used from a shared client elsewhere.
		const related = config({
			ALLOWED_ORIGINS: 'https://apron.shazow.net,https://web.apron.chat',
			AUTH_PASSKEY_RP_ORIGINS: 'https://apron.shazow.net,https://web.apron.chat',
			AUTH_PASSKEY_RP_ID: 'apron.shazow.net',
		});
		expect(related.rpId).toBe('apron.shazow.net');
		expect(related.rpOrigins).toEqual(['https://apron.shazow.net', 'https://web.apron.chat']);
		expect(config({ ALLOWED_ORIGINS: '*', AUTH_PASSKEY_RP_ORIGINS: 'https://unrelated.example', AUTH_PASSKEY_RP_ID: 'apron.chat' }).rpOrigins).toEqual(['https://unrelated.example']);
		// The other rules still hold: exact origins, no wildcards, within ALLOWED_ORIGINS.
		expect(() => config({ ALLOWED_ORIGINS: 'https://apron.shazow.net', AUTH_PASSKEY_RP_ORIGINS: 'https://apron.shazow.net,https://web.apron.chat', AUTH_PASSKEY_RP_ID: 'apron.shazow.net' })).toThrow(/subset of ALLOWED_ORIGINS/);
		expect(() => config({ ALLOWED_ORIGINS: '*', AUTH_PASSKEY_RP_ORIGINS: 'https://*.apron.chat', AUTH_PASSKEY_RP_ID: 'apron.shazow.net' })).toThrow(ConfigError);
		expect(() => config({ ALLOWED_ORIGINS: '*', AUTH_PASSKEY_RP_ORIGINS: 'https://web.apron.chat/app', AUTH_PASSKEY_RP_ID: 'apron.shazow.net' })).toThrow(ConfigError);
		expect(() => config({ ALLOWED_ORIGINS: '*', AUTH_PASSKEY_RP_ORIGINS: 'https://web.apron.chat', AUTH_PASSKEY_RP_ID: 'https://apron.shazow.net' })).toThrow(/AUTH_PASSKEY_RP_ID must be a host name/);
	});

	it("names what it keeps in shared storage by its own host, not a parent RP ID", () => {
		const production = { ALLOWED_ORIGINS: '*', AUTH_PASSKEY_RP_ORIGINS: 'https://web.apron.chat', AUTH_PASSKEY_RP_ID: 'apron.chat' };
		expect(config(production).serverHost).toBe('apron.chat');
		expect(config({ ...production, PUBLIC_ORIGIN: 'https://server.apron.chat' }).serverHost).toBe('server.apron.chat');
		expect(config({ ...production, PUBLIC_ORIGIN: '' }).serverHost).toBe('apron.chat');
		expect(config({ PUBLIC_ORIGIN: 'http://localhost:8787' }).serverHost).toBe('localhost');
		// One that is not an exact origin names nothing, and is refused only where uploads or live text use it.
		expect(config({ ...production, PUBLIC_ORIGIN: 'https://server.apron.chat/' }).serverHost).toBe('apron.chat');
	});
});
