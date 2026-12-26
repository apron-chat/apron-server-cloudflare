import { describe, expect, it } from 'vitest';
import { cleanName } from '../../src/content/user';
import cases from './names.json';

describe('cleanName', () => {
	// The Go server's cases too (its aprond/internal/names/testdata/names.json, the same file), so that a name reads the same on both.
	it('gives what the Go server gives, and changes nothing in a name it cleaned', () => {
		expect(cases.length).toBeGreaterThan(40);
		for (const { why, name, cleaned } of cases) {
			expect(cleanName(name), why).toBe(cleaned);
			expect(cleanName(cleaned), `${why}, cleaned again`).toBe(cleaned);
		}
	});

	it('drops lone surrogates, which only a JavaScript string can hold', () => {
		expect(cleanName('Private \uDC00x')).toBe('Private x');
	});

	it('reads no more than any name limit allows, so a frame full of combining marks costs little', () => {
		const marks = `a${'\u0345\u0300\u0316\u0327\u0334'.repeat(6_000)}`;
		expect(cleanName(marks).length).toBeLessThanOrEqual(2_048);
		// Still past the limits, so refused as too long.
		expect(cleanName('x'.repeat(30_000)).length).toBe(2_048);
	});
});
