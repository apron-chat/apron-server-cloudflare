import { describe, expect, it } from 'vitest';
import { checksumAddress, namehash, parseAddress, parseChainId, recoverAddress, shortAddress, toHex } from '../src/ethereum';
import { blueskyClient, blueskyClientMetadata, parseAccountInput } from '../src/atproto';
import { externalCredentialId, externalSubject, isExternalCredentialId } from '../src/domain';

describe('Ethereum helpers', () => {
	it('checksums addresses as EIP-55 does', () => {
		// EIP-55's own examples.
		for (const address of ['0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB']) {
			expect(checksumAddress(address.toLowerCase())).toBe(address);
		}
		expect(shortAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed')).toBe('0x5aAe…eAed');
	});

	it('hashes ENS names as ENSIP-1 does', () => {
		expect(toHex(namehash(''))).toBe('0'.repeat(64));
		expect(toHex(namehash('eth'))).toBe('93cdeb708b7545dc668eb9280176169d1c33cfd8ed6f04690a0bcc88a93fc4ae');
		expect(toHex(namehash('foo.eth'))).toBe('de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f');
	});

	it('takes only well-formed addresses, chain IDs and signatures', () => {
		expect(parseAddress('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed')).toBe('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed');
		for (const bad of ['5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '0x5aAe', 42, undefined]) expect(parseAddress(bad)).toBeUndefined();
		expect(parseChainId('0x1')).toBe(1);
		expect(parseChainId(8453)).toBe(8453);
		for (const bad of ['1', '0x0', 0, -1, 1.5, '0x']) expect(parseChainId(bad)).toBeUndefined();
		expect(recoverAddress(new Uint8Array(32), `0x${'00'.repeat(65)}`)).toBeUndefined();
		expect(recoverAddress(new Uint8Array(32), '0x1234')).toBeUndefined();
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
