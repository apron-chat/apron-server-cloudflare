import { describe, expect, it } from 'vitest';
import { cleanName } from '../../src/content/user';

describe('cleanName', () => {
	it('drops controls, format characters, private use and lone surrogates', () => {
		expect(cleanName('Ada\u0000\u0007\u001b[31m Lovelace\u007f')).toBe('Ada[31m Lovelace');
		// A right-to-left override and an isolate, which could reverse the text around them.
		expect(cleanName('\u202Egnp.exe\u202C Bob\u2066x\u2069')).toBe('gnp.exe Bobx');
		// Zero-width space, joiner and non-joiner, and a byte order mark.
		expect(cleanName('Z\u200Bo\u200Ce\u200D\uFEFF')).toBe('Zoe');
		expect(cleanName('Priv\uE000ate \uDC00x')).toBe('Private x');
	});

	it('keeps joiners and tags where they change how a name reads, and nowhere else', () => {
		for (const name of [
			'Fam 👨\u200D👩\u200D👧', '👩🏽\u200D💻 Ada', '🏳\uFE0F\u200D🌈', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
			// Persian's non-joiner between letters that join, and a virama's joiner and non-joiner.
			'می\u200Cخواهم', 'क्\u200Dष', 'क्\u200Cष',
		]) expect(cleanName(name)).toBe(name);
		// After a letter that never joins the next, beside a space, doubled, at an end, or among Latin letters, it shows nothing.
		expect(cleanName('دار\u200Cم')).toBe('دارم');
		expect(cleanName('می\u200C خواهم\u200C')).toBe('می خواهم');
		expect(cleanName('مي\u200Dم')).toBe('ميم');
		expect(cleanName('👨\u200Dx\u200D👩')).toBe('👨x👩');
		expect(cleanName('A\u{E0067}\u{E007F}da')).toBe('Ada');
	});

	it('maps compatibility characters (NFKC), folds runs of spaces, and trims', () => {
		expect(cleanName('\uFF26\uFF55\uFF4C\uFF4C\u3000\uFF57\uFF49\uFF44\uFF54\uFF48')).toBe('Full width');
		expect(cleanName('\uFB01ne \u2460')).toBe('fine 1');
		expect(cleanName('  many \u00A0  \u2003 spaces  here  ')).toBe('many spaces here');
		// Tabs and line breaks are controls: dropped, as on the Go server, not made spaces.
		expect(cleanName('two\tparts\nhere')).toBe('twopartshere');
		expect(cleanName('Café')).toBe('Café');
	});

	it('leaves nothing of a name made only of what it drops', () => {
		expect(cleanName('\u200B\u202E \u0000 ')).toBe('');
		expect(cleanName('\u0378 ')).toBe('');
		expect(cleanName('Ordinary name')).toBe('Ordinary name');
	});

	it('drops an unassigned code point and keeps the rest of the name', () => {
		expect(cleanName('a\u0378b')).toBe('ab');
		expect(cleanName('Ada \u{E0080}Lovelace')).toBe('Ada Lovelace');
	});
});
