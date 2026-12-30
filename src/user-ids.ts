/*
 * This server's user ID rules for archives it imports: which
 * archive user IDs may hold an account here as themselves, and where one
 * that may not starts from. @apron/archive's planImport takes them as its
 * UserIdRules; Store.restoreUsers checks placeholders with them again.
 */

import { type UserIdRules, defaultUserIdRules } from "@apron/archive";
import { isRemoteForm } from "./remote/address";

/**
 * The registered user `APRON_ADMIN_TOKEN` signs in as, always an admin. It
 * never holds a passkey, so deleting the token turns it off completely.
 */
export const ADMIN_USER_ID = "admin";

/**
 * A registered user's bot is `bot_` plus the owner's `user_id`. Guests are
 * `guest_<n>` and registered users `<name>_<digits>` or `u_…`, never starting
 * `guest_` or `bot_`, so the prefix names bots alone.
 */
export const BOT_ID_PREFIX = "bot_";

/**
 * Whether a user id is a guest's (`guest_<n>`); no registered user_id may
 * start so. A remote user's (ext:remote) is in the remote form, whatever its
 * server named it: `guest_<n>@<host>` is another server's guest, a stored
 * account here.
 */
export function isGuestId(userId: string): boolean {
	return userId.startsWith("guest_") && !isRemoteForm(userId);
}

/** Whether a `user_id` is an owner's bot's (`bot_<owner>`); a user may also be a bot by role (`isBot`). */
export function isBotId(userId: string | undefined): boolean {
	return userId?.startsWith(BOT_ID_PREFIX) === true;
}

/**
 * The shape of a `user_id` an admin may issue (`/invite-token`, `/rename`):
 * 1 to 64 letters, digits, `_`, `.` or `-`, starting with a letter or digit
 * and ending with a letter, digit or `_`, so that `@` and the whole ID make
 * a mention in text (Appendix A.3), and not a guest's or bot's.
 */
export function issuableShape(userId: string): boolean {
	return /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,62}[A-Za-z0-9_])?$/.test(userId) && !/^(guest|bot)(_|$)/i.test(userId);
}

/**
 * The shape of a bot's `user_id` a mod may choose (`/invite-bot
 * <bot_user_id>`): `bot_`, then what an admin may issue (issuableShape)
 * without `.`, 64 characters in all, so its mention reads whole. No `.`, so
 * none is `bot_` and an external sign-in's name (`alice.bsky.social`,
 * externalUserId), which a later account could take as its `user_id`.
 */
export function customBotShape(userId: string): boolean {
	const named = userId.slice(BOT_ID_PREFIX.length);
	return userId.length <= 64 && userId.startsWith(BOT_ID_PREFIX) && !named.includes(".") && issuableShape(named);
}

/**
 * The `user_id` a new account takes from its external sign-in's own name,
 * a Bluesky handle or an ENS name (`alice.bsky.social`, `vitalik.eth`), as
 * it is: lowercase ASCII labels of letters, digits and inner `-`, two or
 * more joined by `.`, at most 64 characters, which a mention takes whole
 * (Appendix A.3). Undefined for any other name (one with other characters,
 * such as an ENS name in another script, or longer), which then takes a
 * `user_id` from the account's display name, as any new account does.
 */
export function externalUserId(name: string | undefined): string | undefined {
	const id = name?.trim().toLowerCase();
	return id && id.length <= 64 && DOTTED_NAME.test(id) ? id : undefined;
}

/** Two or more labels of ASCII letters and digits, with inner `-`, joined by `.`. */
const DOTTED_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Whether an archive's `user_id` may stand here as itself, matched or as a
 * placeholder account: the shape an admin may issue (issuableShape), and
 * not a server notice's (`~…`) or the admin's.
 */
export function restorableUserId(userId: unknown): userId is string {
	return typeof userId === "string" && issuableShape(userId) && userId.toLowerCase() !== ADMIN_USER_ID;
}

/**
 * The rules as planImport takes them: the admin may be matched (its account
 * exists), never made. An ID that cannot stand here starts from
 * `imported-` and its letters, digits, `_` and `-` (the library's default).
 */
export const USER_ID_RULES: UserIdRules = {
	restorable: restorableUserId,
	matchable: (userId) => restorableUserId(userId) || userId === ADMIN_USER_ID,
	placeholderBase: defaultUserIdRules.placeholderBase,
};
