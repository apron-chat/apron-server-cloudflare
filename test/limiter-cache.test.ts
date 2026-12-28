import { describe, expect, it } from 'vitest';
import { LIMITER_FLUSH_MS, LIMITER_UNWRITTEN_EVENTS, LimiterCache, type RawLimitRow } from '../src/limiter-cache';
import { GLOBAL_PRINCIPAL, ipPrincipal, userPrincipal, type PrincipalKey } from '../src/principals';

/** A stand-in for the store's limiter row write, recording each one. */
function host() {
	const writes: { key: string; posts_day: number; at: number }[] = [];
	return { writes, cacheHost: { write(row: RawLimitRow, now: number) { writes.push({ key: row.principal_key, posts_day: row.posts_day, at: now }); } } };
}

const noon = Date.parse('2026-09-21T12:00:00Z');

function row(principalKey: PrincipalKey, postsDay = 0, scope = 'history'): RawLimitRow {
	return { scope, principal_key: principalKey, level: 0, level_ms: 0, day: '2026-09-21', posts_day: postsDay, registrations_day: 0, uploads_day: 0, updated_ms: noon };
}

/** Caches a row and charges it once, which writes it: it then holds charges within a minute. */
function warm(cache: LimiterCache, principalKey: PrincipalKey, now: number): void {
	cache.loaded(row(principalKey), now);
	charge(cache, principalKey, now);
}

/** Charges `weight` more to the cached row's day count at `now`. */
function charge(cache: LimiterCache, principalKey: PrincipalKey, now: number, weight = 1): void {
	const current = cache.get('history', principalKey)!;
	cache.change({ ...current, posts_day: current.posts_day + weight }, now, weight);
}

describe('limiter cache', () => {
	it('holds a principal\'s rows in the minute-limited scopes, never a server-wide one', () => {
		const cache = new LimiterCache(host().cacheHost);
		expect(cache.covers('history', userPrincipal('reader'))).toBe(true);
		expect(cache.covers('history', GLOBAL_PRINCIPAL)).toBe(false);
		expect(cache.covers('upload', userPrincipal('reader'))).toBe(false);
		cache.loaded(row(GLOBAL_PRINCIPAL), noon);
		cache.loaded(row(userPrincipal('reader'), 0, 'upload'), noon);
		expect(cache.size).toBe(0);
	});

	it('writes a loaded row\'s first charge through, and holds the next within a minute of it, writing them a minute on', () => {
		const { writes, cacheHost } = host();
		const cache = new LimiterCache(cacheHost);
		cache.loaded(row(userPrincipal('reader'), 1), noon);
		charge(cache, userPrincipal('reader'), noon);
		expect(writes).toEqual([{ key: 'user:reader', posts_day: 2, at: noon }]);
		charge(cache, userPrincipal('reader'), noon + 1_000);
		charge(cache, userPrincipal('reader'), noon + LIMITER_FLUSH_MS - 1);
		expect(writes).toHaveLength(1);
		expect(cache.peek('history', userPrincipal('reader'))?.posts_day).toBe(4);
		charge(cache, userPrincipal('reader'), noon + LIMITER_FLUSH_MS);
		expect(writes[1]).toEqual({ key: 'user:reader', posts_day: 5, at: noon + LIMITER_FLUSH_MS });
		// The write moves `updated_ms`, and starts the next minute.
		expect(cache.peek('history', userPrincipal('reader'))?.updated_ms).toBe(noon + LIMITER_FLUSH_MS);
		charge(cache, userPrincipal('reader'), noon + LIMITER_FLUSH_MS + 1_000);
		expect(writes).toHaveLength(2);
	});

	it('writes once it would hold LIMITER_UNWRITTEN_EVENTS events unwritten, counting a charge\'s weight', () => {
		const { writes, cacheHost } = host();
		const cache = new LimiterCache(cacheHost);
		cache.loaded(row(userPrincipal('reader')), noon);
		for (let index = 1; index <= 1 + 2 * LIMITER_UNWRITTEN_EVENTS; index++) charge(cache, userPrincipal('reader'), noon + index);
		// The first, then every LIMITER_UNWRITTEN_EVENTS-th after it.
		expect(writes.map((write) => write.posts_day)).toEqual([1, 1 + LIMITER_UNWRITTEN_EVENTS, 1 + 2 * LIMITER_UNWRITTEN_EVENTS]);
		charge(cache, userPrincipal('reader'), noon + 100);
		charge(cache, userPrincipal('reader'), noon + 101, LIMITER_UNWRITTEN_EVENTS - 1);
		expect(writes.at(-1)?.posts_day).toBe(2 + 2 * LIMITER_UNWRITTEN_EVENTS + LIMITER_UNWRITTEN_EVENTS - 1);
		// A charge that alone reaches it is written however recent the last write.
		charge(cache, userPrincipal('reader'), noon + 102, LIMITER_UNWRITTEN_EVENTS);
		expect(writes).toHaveLength(5);
	});

	it('writes through on a new UTC day, however recent the last write', () => {
		const { writes, cacheHost } = host();
		const cache = new LimiterCache(cacheHost);
		const lateNight = Date.parse('2026-09-21T23:59:50Z');
		cache.loaded(row(userPrincipal('reader'), 5), lateNight);
		charge(cache, userPrincipal('reader'), lateNight);
		charge(cache, userPrincipal('reader'), lateNight + 5_000);
		expect(writes).toEqual([{ key: 'user:reader', posts_day: 6, at: lateNight }]);
		charge(cache, userPrincipal('reader'), lateNight + 15_000);
		expect(writes[1]).toEqual({ key: 'user:reader', posts_day: 8, at: lateNight + 15_000 });
	});

	it('forgets at most a few events of a row through each eviction, so a daily cap holds within its bound', () => {
		// Each cycle is a new instance over the same stored row: an eviction.
		const cap = 10;
		let stored = row(userPrincipal('reader'));
		let served = 0;
		for (let cycle = 0; cycle < 20; cycle++) {
			const cache = new LimiterCache({ write(next) { stored = { ...next }; } });
			cache.loaded(stored, noon + cycle * 15_000);
			for (let index = 0; index < 50; index++) {
				if (cache.get('history', userPrincipal('reader'))!.posts_day >= cap) break;
				charge(cache, userPrincipal('reader'), noon + cycle * 15_000 + index);
				served += 1;
			}
		}
		expect(served).toBeLessThanOrEqual(cap + 6);
		// Stopping short of the cap each time forgets at most LIMITER_UNWRITTEN_EVENTS - 1 a wake, for one written.
		stored = row(userPrincipal('other'));
		served = 0;
		for (let cycle = 0; cycle < 100; cycle++) {
			const cache = new LimiterCache({ write(next) { stored = { ...next }; } });
			cache.loaded(stored, noon + cycle * 15_000);
			for (let index = 0; index < LIMITER_UNWRITTEN_EVENTS; index++) {
				if (cache.get('history', userPrincipal('other'))!.posts_day >= cap) break;
				charge(cache, userPrincipal('other'), noon + cycle * 15_000 + index);
				served += 1;
			}
		}
		expect(served).toBeLessThanOrEqual(LIMITER_UNWRITTEN_EVENTS * cap);
	});

	it('writes the least recently used row past the cap only if it holds changes', () => {
		const { writes, cacheHost } = host();
		const cache = new LimiterCache(cacheHost, 2);
		warm(cache, userPrincipal('a'), noon);
		warm(cache, userPrincipal('b'), noon);
		writes.length = 0;
		charge(cache, userPrincipal('a'), noon + 1_000);
		// `a` is now the most recently used: `b`, clean, goes unwritten.
		cache.loaded(row(userPrincipal('c')), noon);
		expect(cache.peek('history', userPrincipal('b'))).toBeUndefined();
		expect(writes).toEqual([]);
		charge(cache, userPrincipal('c'), noon + 2_000);
		// `a` holds a charge it has not written: written as it goes.
		cache.loaded(row(userPrincipal('d')), noon + 3_000);
		expect(cache.peek('history', userPrincipal('a'))).toBeUndefined();
		expect(writes.filter((write) => write.key === 'user:a')).toEqual([{ key: 'user:a', posts_day: 2, at: noon + 3_000 }]);
		expect(cache.size).toBe(2);
	});

	it('writes out a row before the store moves it, and drops a deleted one unwritten', () => {
		const { writes, cacheHost } = host();
		const cache = new LimiterCache(cacheHost);
		warm(cache, userPrincipal('a'), noon);
		cache.loaded(row(userPrincipal('b')), noon);
		cache.loaded(row(userPrincipal('b'), 0, 'post'), noon);
		writes.length = 0;
		charge(cache, userPrincipal('a'), noon + 1_000);
		expect(cache.writeOut('history', userPrincipal('a'), noon + 2_000)).toBe(true);
		expect(writes).toEqual([{ key: 'user:a', posts_day: 2, at: noon + 2_000 }]);
		// Nothing unwritten: uncached without a write.
		expect(cache.writeOut('history', userPrincipal('b'), noon + 2_000)).toBe(false);
		cache.dropPrincipal(userPrincipal('b'));
		expect(cache.size).toBe(0);
		expect(writes).toHaveLength(1);
	});

	it('keeps, written, a row cleanup would delete only while it holds changes made since the cutoff', () => {
		const { writes, cacheHost } = host();
		const cache = new LimiterCache(cacheHost);
		warm(cache, userPrincipal('recent'), noon);
		warm(cache, userPrincipal('stale'), noon);
		warm(cache, userPrincipal('clean'), noon);
		writes.length = 0;
		charge(cache, userPrincipal('recent'), noon + 30_000);
		charge(cache, userPrincipal('stale'), noon + 1_000);
		expect(cache.keepIfChanged('history', userPrincipal('recent'), noon + 10_000, noon + 40_000)).toBe(true);
		expect(writes).toEqual([{ key: 'user:recent', posts_day: 2, at: noon + 40_000 }]);
		expect(cache.keepIfChanged('history', userPrincipal('stale'), noon + 10_000, noon + 40_000)).toBe(false);
		expect(cache.keepIfChanged('history', userPrincipal('clean'), noon + 10_000, noon + 40_000)).toBe(false);
		expect(writes).toHaveLength(1);
		expect(cache.size).toBe(0);
	});

	it('restores what a rolled-back transaction changed, rows it evicted too, and keeps what a committed one did', () => {
		const { writes, cacheHost } = host();
		const cache = new LimiterCache(cacheHost, 2);
		warm(cache, userPrincipal('a'), noon);
		warm(cache, userPrincipal('b'), noon);
		writes.length = 0;
		charge(cache, userPrincipal('a'), noon + 1_000);
		cache.begin();
		charge(cache, userPrincipal('b'), noon + 2_000);
		// Evicts `a`, writing its charge: the rollback undoes that write, so `a` must come back holding it.
		cache.loaded(row(userPrincipal('c')), noon + 2_000);
		expect(writes).toHaveLength(1);
		cache.rollback();
		expect(cache.peek('history', userPrincipal('a'))?.posts_day).toBe(2);
		expect(cache.peek('history', userPrincipal('b'))?.posts_day).toBe(1);
		expect(cache.peek('history', userPrincipal('c'))).toBeUndefined();
		expect(cache.size).toBe(2);
		// Still unwritten, as far as the cache knows: a later eviction writes it again.
		cache.loaded(row(userPrincipal('d')), noon + 3_000);
		cache.loaded(row(userPrincipal('e')), noon + 3_000);
		expect(writes.filter((write) => write.key === 'user:a')).toHaveLength(2);

		cache.begin();
		charge(cache, userPrincipal('e'), noon + 4_000);
		cache.commit();
		cache.begin();
		cache.rollback();
		expect(cache.peek('history', userPrincipal('e'))?.posts_day).toBe(1);
	});
});
