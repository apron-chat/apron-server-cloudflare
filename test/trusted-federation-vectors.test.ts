import { describe, expect, it } from 'vitest';
import { addressAuthority, authorityFitsId, linkWebhookUrlError, normalizeAddress, parseInvite, remoteIdError, remoteUserIdCandidates, requestId, withoutRemoteName } from '../src/remote/address';
import { signInOutcome, type ReplyFrame } from '../src/remote/link-connection';
import { digestOperation } from '../src/store/rows';
// The shared vectors of the trusted federation recipe (shazow/apron, recipes/trusted_federation.json), which Go's
// aprond runs too: the submodule test/apron (`git submodule update --init test/apron`).
import vectors from './apron/recipes/trusted_federation.json';

type Case = { name: string; input: any; want: any };

const bytes = (text: string) => new TextEncoder().encode(text).length;

/** Each group's check of one case, against the functions the server runs. */
const checks: Record<string, (input: any, want: any) => void | Promise<void>> = {
	// /remote invite and connect: an address normalized, whose host and port must end its remote users' user_ids.
	addresses(input: string, want) {
		const address = normalizeAddress(input);
		const got = address === undefined || !authorityFitsId(addressAuthority(address)) ? { refused: true } : { address, id_host: addressAuthority(address) };
		expect(got).toEqual(want);
	},
	// An act-as request's ext.remote.user_id: refused, or the user_id a new remote user takes on a server with none.
	remote_user_ids(input: { user_id: string; server: string }, want) {
		const got = remoteIdError(input.user_id) ? { refused: true } : { user_id: remoteUserIdCandidates(input.user_id, normalizeAddress(input.server)!)[0] };
		expect(got).toEqual(want);
	},
	// The request id a mirror sends for its user's request.
	async request_ids(input: { user_id: string; id: string }, want) {
		const raw = `${input.user_id}:${input.id}`;
		const got = await requestId(raw);
		if (!want.hashed) return expect(got).toBe(want.id);
		expect(got).not.toBe(raw);
		expect(bytes(got)).toBeLessThanOrEqual(128);
		expect(await requestId(raw)).toBe(got);
	},
	// Whether a resend is the same request: the owner's dedup fingerprint, which leaves ext.remote.name out.
	dedup_params(input: Record<'a' | 'b', { method: string; params: Record<string, unknown> }>, want) {
		const digest = ({ method, params }: { method: string; params: Record<string, unknown> }) => digestOperation(method, withoutRemoteName(params));
		expect(digest(input.a) === digest(input.b)).toBe(want.duplicate);
	},
	link_webhook_urls(input: { url: string; server: string }, want) {
		expect(linkWebhookUrlError(input.url, input.server) === null).toBe(want.accepted);
	},
	invites(input: string, want) {
		expect(parseInvite(input) ?? { refused: true }).toEqual(want);
	},
	// What LinkConnection.open makes of the owner's answer to its auth.
	sign_in(input: { self: string; reply: ReplyFrame }, want) {
		expect(signInOutcome(input.reply, input.self).outcome).toBe(want.outcome);
	},
};

// Every array but `notes`, which says what each group is.
const groups = Object.entries(vectors as Record<string, unknown>).filter((entry): entry is [string, Case[]] => entry[0] !== 'notes' && Array.isArray(entry[1]));

describe('trusted federation vectors (shazow/apron recipes/trusted_federation.json)', () => {
	it('has a check for every group, and cases in each', () => {
		expect(groups.map(([group]) => group).filter((group) => !checks[group])).toEqual([]);
		for (const [group, cases] of groups) expect(cases.length, group).toBeGreaterThan(0);
	});

	for (const [group, cases] of groups) {
		const check = checks[group];
		if (!check) continue;
		for (const { name, input, want } of cases) it(`${group}: ${name}`, () => check(input, want));
	}
});
