import { describe, expect, it } from 'vitest';
import { EMAIL_POLICY } from '../src/budget';
import { ConfigError, loadConfig } from '../src/config';
import { emailCode, emailInbox, emailLink, emailLinkToken, emailMessage, isEmailCode, normalizeEmail, parseEmailLinkToken, validEmailState } from '../src/email';

describe('email sign-in building blocks (§4.11)', () => {
	it('takes plain addresses in one lowercase spelling, printable states, and uniform six-digit codes', () => {
		expect(normalizeEmail('  Ada@Example.COM ')).toBe('ada@example.com');
		expect(normalizeEmail('ada.lovelace+chat@mail.example.co.uk')).toBe('ada.lovelace+chat@mail.example.co.uk');
		for (const value of [
			'', 'ada', '@example.com', 'ada@', 'ada@example', 'a@b@example.com', 'Ada <ada@example.com>', '"ada"@example.com',
			'`ada`@example.com', 'ada@example.com\r\nBcc: eve@example.com', 'ada @example.com', '.ada@example.com', 'a..da@example.com',
			'ada@-example.com', 'ada@example.123', 'ada@[127.0.0.1]', `${'a'.repeat(65)}@example.com`, `ada@${'a'.repeat(250)}.com`, 42, null,
		]) expect(normalizeEmail(value), String(value)).toBeNull();
		// The limit on emails to one inbox sees through a +tag.
		expect(['ada+x@example.com', 'ada+x+y@example.com', 'ada@example.com', '+x@example.com'].map(emailInbox)).toEqual(['ada@example.com', 'ada@example.com', 'ada@example.com', '+x@example.com']);
		expect([validEmailState('q8Rz-0123456789ab'), validEmailState('x'.repeat(256))]).toEqual([true, true]);
		// Unguessable: a code presented with it works on any connection (§4.11.2).
		for (const state of ['', 'q8Rz', 'x'.repeat(15), 'x'.repeat(257), 'a b'.repeat(6), 'é'.repeat(16)]) expect(validEmailState(state), state).toBe(false);
		const codes = Array.from({ length: 200 }, emailCode);
		for (const code of codes) expect(isEmailCode(code), code).toBe(true);
		expect(new Set(codes).size).toBeGreaterThan(190);
		for (const token of ['12345', '1234567', '12345a', 'apron_email_x']) expect(isEmailCode(token), token).toBe(false);
	});

	it('writes links with the state in the fragment, and emails worded for what approving does', () => {
		expect(emailLink('https://link.apron.chat/', { server: 'wss://chat.example/ws', token: 'apron_email_Hk41x9', state: 'q8Rz' }))
			.toBe('https://link.apron.chat/#server=wss://chat.example/ws&token=apron_email_Hk41x9&state=q8Rz');
		// The page's own fragment is replaced; a state's reserved characters are encoded.
		expect(emailLink('https://web.example/login?x=1#old', { server: 'wss://chat.example/', token: 't', state: 'https://a&b=c#d' }))
			.toBe('https://web.example/login?x=1#server=wss://chat.example/&token=t&state=https%3A%2F%2Fa%26b%3Dc%23d');
		const signIn = emailMessage({ server: 'Demo', address: 'wss://chat.example/', code: '012345', link: 'https://link.example/#token=t', purpose: { kind: 'sign-in', userId: 'ada_1' }, minutes: 10 });
		expect(signIn.subject).toBe('012345 is your Demo code');
		// The server's address, and where to type the code (§4.11.2).
		expect(signIn.text).toContain('Your code for wss://chat.example/ is 012345');
		expect(signIn.text).toContain('Type it only in an app connected to wss://chat.example/');
		expect(signIn.text).toContain('sign in to Demo as ada_1');
		expect(signIn.text).toContain('The code and the link expire in 10 minutes and work once.');
		expect(signIn.html).toContain('is <strong>012345</strong>, to sign in to Demo as ada_1.');
		expect(signIn.html).toContain('<a href="https://link.example/#token=t">https://link.example/#token=t</a>');
		const signUp = emailMessage({ server: 'Demo', address: 'wss://chat.example/', code: '1', purpose: { kind: 'sign-up' }, minutes: 10 }).text;
		expect(signUp).toContain('create an account on Demo');
		expect(signUp).toContain('The code expires in 10 minutes and works once.');
		expect(signUp).not.toContain('link');
		expect(emailMessage({ server: 'Demo', address: 'wss://chat.example/', code: '1', purpose: { kind: 'add', userId: 'ada_1' }, minutes: 10 }).text).toContain('add this address to ada_1 on Demo');
		const [proposal, secret] = ['0123456789abcdef'.repeat(4), 'q'.repeat(22)];
		expect(parseEmailLinkToken(emailLinkToken(proposal, secret))).toEqual({ proposal, secret });
		for (const token of ['apron_email_x', emailLinkToken(proposal, 'short'), 'apron_session_x', '123456']) expect(parseEmailLinkToken(token), token).toBeNull();
		// A title cannot add markup, or header lines.
		expect(emailMessage({ server: '<img src=x>', address: 'wss://chat.example/', code: '1', purpose: { kind: 'sign-up' }, minutes: 1 }).html).not.toContain('<img');
		expect(emailMessage({ server: 'Evil\r\nBcc: x', address: 'wss://chat.example/', code: '1', purpose: { kind: 'sign-up' }, minutes: 1 }).subject).toBe('1 is your Evil Bcc: x code');
	});

	it('is on with AUTH_EMAIL_FROM, from the plan with AUTH_EMAIL_<KEY> overrides, and refuses anything missing or malformed', () => {
		const EMAIL = { send: async () => ({ messageId: 'x' }) };
		const config = (extra: Record<string, unknown>) => loadConfig({ NODE_ENV: 'test', ...extra } as Parameters<typeof loadConfig>[0]).email;
		const on = { EMAIL, AUTH_EMAIL_FROM: 'Login@Example.com', AUTH_EMAIL_SERVER: 'wss://chat.example' };
		expect(EMAIL_POLICY).toMatchObject({ addressesPerUser: 1, sendsPerDay: 190 });
		for (const off of [{}, { EMAIL }, { EMAIL, AUTH_EMAIL_FROM: '' }]) expect(config(off)).toBeUndefined();
		expect(config(on)).toEqual({ policy: EMAIL_POLICY, from: 'login@example.com', linkUrl: 'https://link.apron.chat/', server: 'wss://chat.example/' });
		expect(config({ ...on, AUTH_EMAIL_SERVER: 'ws://localhost:8787/ws', AUTH_EMAIL_LINK_URL: 'http://localhost:5173/#x', AUTH_EMAIL_ADDRESSES_PER_USER: '3', AUTH_EMAIL_SENDS_PER_DAY: '50', AUTH_EMAIL_MAX_FAILURES: '' }))
			.toMatchObject({ server: 'ws://localhost:8787/ws', linkUrl: 'http://localhost:5173/', policy: { ...EMAIL_POLICY, addressesPerUser: 3, sendsPerDay: 50 } });
		for (const wrong of [
			{ EMAIL: undefined }, { AUTH_EMAIL_FROM: 'Login <login@example.com>' }, { AUTH_EMAIL_SERVER: undefined }, { AUTH_EMAIL_SERVER: 'https://chat.example/' },
			{ AUTH_EMAIL_LINK_URL: 'http://web.example/' }, { AUTH_EMAIL_LINK_URL: 'javascript:alert(1)' }, { AUTH_EMAIL_ADDRESSES_PER_USER: '6' }, { AUTH_EMAIL_MAX_FAILURES: 'x' },
			{ AUTH_EMAIL_PROPOSAL_SECONDS: '3600' }, { AUTH_EMAIL_SENDS_PER_DAY: '2' }, { AUTH_EMAIL_SENDS_A_DAY: '20' },
		]) expect(() => config({ ...on, ...wrong }), JSON.stringify(wrong)).toThrow(ConfigError);
	});
});
