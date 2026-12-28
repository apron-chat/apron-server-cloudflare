/*
 * Principal keys: whom a limiter row counts for (`principal_limits`
 * `principal_key`, and the limiter-row cache's entries), and whom an event
 * acts for (an overrun's principals). One constructor per kind, so that the
 * charge, the read and the cleanup of a kind build the same key. The stored
 * form is `<kind>:<id>`, or `global` for the server's totals.
 */

/** A key made by one of the constructors below; a row read back from `principal_limits` holds one. */
export type PrincipalKey = string & { readonly __brand: "PrincipalKey" };

/** The server's totals in a scope. */
export const GLOBAL_PRINCIPAL = "global" as PrincipalKey;

/** A registered user's (a bot's, a link's and a remote user's too). */
export function userPrincipal(userId: string): PrincipalKey {
	return `user:${userId}` as PrincipalKey;
}

/** An address's, by its IP key (ip.ts), or a webhook call's (`webhook:<user_id>`). */
export function ipPrincipal(ipKey: string): PrincipalKey {
	return `ip:${ipKey}` as PrincipalKey;
}

/** The guests of an address together, by its IP key: the internal tier `anonymous`. */
export function guestsPrincipal(ipKey: string): PrincipalKey {
	return `anonymous:${ipKey}` as PrincipalKey;
}

/** A link's (extension `ext:remote`): what its remote users' writes are charged to, in place of an address. */
export function linkPrincipal(linkId: string): PrincipalKey {
	return `link:${linkId}` as PrincipalKey;
}

/** A link's new remote users a minute (`remoteNewUsersPerMinute`). */
export function linkUsersPrincipal(linkId: string): PrincipalKey {
	return `link-users:${linkId}` as PrincipalKey;
}

/** A link's new messages as its remote users a minute (`remoteMirrorMessagesPerMinute`). */
export function linkMessagesPrincipal(linkId: string): PrincipalKey {
	return `link-messages:${linkId}` as PrincipalKey;
}

/** An IPv6 /48's sign-in emails, by its prefix key. */
export function prefixPrincipal(prefixKey: string): PrincipalKey {
	return `prefix:${prefixKey}` as PrincipalKey;
}

/** One address's sign-in emails, by its address key. */
export function addressPrincipal(addressKey: string): PrincipalKey {
	return `address:${addressKey}` as PrincipalKey;
}

/** The user a user's key (userPrincipal) names; undefined for any other kind. */
export function principalUserId(key: string): string | undefined {
	return key.startsWith("user:") ? key.slice("user:".length) : undefined;
}
