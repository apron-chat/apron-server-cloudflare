import { describe, expect, it } from 'vitest';
import { checksumAddress, parseAddress, parseChainId, shortAddress, siweMessage, wellFormedSignature } from '../src/ethereum';
import { blueskyClient, blueskyClientMetadata, parseAccountInput } from '../src/atproto';
import { externalCredentialId, externalSubject, isExternalCredentialId } from '../src/domain';
import { externalUserId, issuableShape } from '../src/user-ids';

describe('Ethereum helpers', () => {
	it('checksums addresses as EIP-55 does', () => {
		// EIP-55's own examples.
		for (const address of ['0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB']) {
			expect(checksumAddress(address.toLowerCase())).toBe(address);
		}
		expect(shortAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed')).toBe('0x5aAe…eAed');
	});

	it('writes the EIP-4361 message a wallet shows', () => {
		expect(siweMessage({
			domain: 'chat.example', address: '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed', statement: 'Sign in to Chat.', uri: 'https://chat.example',
			chainId: 1, nonce: 'abcdef0123456789', issuedAt: new Date('2026-12-06T00:00:00Z'), expirationTime: new Date('2026-12-06T00:10:00Z'),
		})).toBe([
			'chat.example wants you to sign in with your Ethereum account:', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '', 'Sign in to Chat.', '',
			'URI: https://chat.example', 'Version: 1', 'Chain ID: 1', 'Nonce: abcdef0123456789', 'Issued At: 2026-12-06T00:00:00.000Z', 'Expiration Time: 2026-12-06T00:10:00.000Z',
		].join('\n'));
	});

	it('takes only well-formed addresses, chain IDs and signatures', () => {
		expect(parseAddress('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed')).toBe('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed');
		for (const bad of ['5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '0x5aAe', 42, undefined]) expect(parseAddress(bad)).toBeUndefined();
		expect(parseChainId('0x1')).toBe(1);
		expect(parseChainId(8453)).toBe(8453);
		for (const bad of ['1', '0x0', 0, -1, 1.5, '0x']) expect(parseChainId(bad)).toBeUndefined();
		expect(wellFormedSignature(`0x${'00'.repeat(65)}`)).toBe(true);
		for (const bad of ['0x1234', `${'00'.repeat(65)}`, `0x${'0'.repeat(129)}`, 7]) expect(wellFormedSignature(bad)).toBe(false);
	});
});

describe('AT Protocol helpers', () => {
	it('reads a handle or a DID as people type them', () => {
		expect(parseAccountInput(' @Alice.bsky.social ')).toEqual({ handle: 'alice.bsky.social' });
		expect(parseAccountInput('did:plc:abcdefghijklmnopqrstuvwx')).toEqual({ did: 'did:plc:abcdefghijklmnopqrstuvwx' });
		expect(parseAccountInput('did:web:example.com')).toEqual({ did: 'did:web:example.com' });
		for (const bad of ['alice', 'alice.local', 'alice.bsky.social/x', 'did:plc:short', '', 7]) expect(parseAccountInput(bad)).toBeUndefined();
	});

	it('describes this server as a public client that asks only for atproto', () => {
		expect(blueskyClientMetadata('https://chat.example', 'Chat')).toEqual({
			client_id: 'https://chat.example/oauth/bluesky/client-metadata.json', client_name: 'Chat', client_uri: 'https://chat.example',
			redirect_uris: ['https://chat.example/oauth/bluesky/callback'], scope: 'atproto', grant_types: ['authorization_code'],
			response_types: ['code'], token_endpoint_auth_method: 'none', application_type: 'web', dpop_bound_access_tokens: true,
		});
	});

	it('is a loopback client on http://localhost, for development, and no client elsewhere off https', () => {
		expect(blueskyClient('https://chat.example')).toEqual({ clientId: 'https://chat.example/oauth/bluesky/client-metadata.json', redirectUri: 'https://chat.example/oauth/bluesky/callback' });
		expect(blueskyClient('http://localhost:8787')).toEqual({
			clientId: 'http://localhost?redirect_uri=http%3A%2F%2F127.0.0.1%3A8787%2Foauth%2Fbluesky%2Fcallback&scope=atproto',
			redirectUri: 'http://127.0.0.1:8787/oauth/bluesky/callback',
		});
		expect(blueskyClient('http://localhost')?.redirectUri).toBe('http://127.0.0.1/oauth/bluesky/callback');
		for (const origin of ['http://chat.example', 'http://127.0.0.1:8787', 'https://chat.example/', 'not a url']) expect(blueskyClient(origin)).toBeUndefined();
	});
});

it('names external sign-ins apart from passkeys', () => {
	expect(externalCredentialId('ethereum', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed')).toBe('ext:eth:0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed');
	expect(externalSubject('ext:did:plc:abcdefghijklmnopqrstuvwx')).toEqual({ kind: 'bluesky', subject: 'did:plc:abcdefghijklmnopqrstuvwx' });
	expect(isExternalCredentialId('AAECAwQ')).toBe(false);
});

describe('a sign-in\'s own name as a user_id', () => {
	it('takes a handle or ENS name as it is, lowercased, where a mention takes it whole', () => {
		expect(externalUserId('alice.bsky.social')).toBe('alice.bsky.social');
		expect(externalUserId(' Vitalik.ETH ')).toBe('vitalik.eth');
		expect(externalUserId('my-name.example.com')).toBe('my-name.example.com');
	});
	it('leaves out anything else, which then takes a user_id from the display name', () => {
		for (const name of [undefined, '', 'alice', 'café.eth', '🦄.eth', '_x.eth', 'a..eth', '-a.eth', 'a-.eth', `${'a'.repeat(61)}.eth`]) expect(externalUserId(name)).toBeUndefined();
		expect(externalUserId(`${'a'.repeat(60)}.eth`)).toBe(`${'a'.repeat(60)}.eth`);
	});
	it('is an ID an admin may issue, so archives and renames keep it', () => {
		expect(issuableShape('alice.bsky.social')).toBe(true);
		expect(issuableShape('vitalik.eth')).toBe(true);
		expect(issuableShape('alice.')).toBe(false);
	});
});
