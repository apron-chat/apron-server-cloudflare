/*
 * The Push conformance suite: what every Push part must do, as the runtime
 * relies on it (src/index.ts: push_register and push_unregister, a
 * message's wakes and their claims, `unread`, revoked and gone
 * registrations, held wakes' messages, `/status`). Run on the SQLite-backed
 * part (openStore) and on MemoryPush (test/store/support/memory-push.ts) by
 * test/store/push.test.ts.
 *
 * The suite observes a part through its own methods only. What a claim
 * reads besides push state (users and their roles, memberships, the log)
 * the fixture sets up: every user it makes is registered and in `general`.
 * Time moves only by `advance`, so no two registrations share a moment.
 */

import type { PushPolicy } from "../../../src/budget";
import { WAKE_SCOPES } from "../../../src/domain";
import { type Push, StoreError } from "../../../src/store";

export interface PushFixture {
	push: Push;
	policy: PushPolicy;
	now(): number;
	advance(ms: number): void;
	/** A registered user, a member of `general`, holding `roles`. */
	user(userId: string, roles?: readonly string[]): void;
	/** Posts `text` by `userId` in `roomId`; the message's ID. */
	post(userId: string, roomId: string, text: string): string;
}

/** Runs `body` against a fresh part with `policy`, and its fixture. */
export type WithPushFixture = (policy: PushPolicy, body: (fixture: PushFixture) => void | Promise<void>) => Promise<void>;

export interface Runner {
	describe(name: string, body: () => void): void;
	it(name: string, body: () => Promise<void>): void;
	expect: (actual: unknown) => {
		toBe(expected: unknown): void;
		toEqual(expected: unknown): void;
		toThrow(expected?: unknown): void;
		toBeNull(): void;
	};
}

const KEYS = { p256dh: "p".repeat(87), auth: "a".repeat(22) };
const { mentions, replies, joined, unread } = WAKE_SCOPES;

export function describePush(name: string, base: PushPolicy, withFixture: WithPushFixture, { describe, it, expect }: Runner): void {
	/** The policy for a test: generous allowances, so only what a test sets limits it. */
	const policy = (overrides: Partial<PushPolicy> = {}): PushPolicy => ({
		...base, wakesPerMessage: 10, pushesPerDay: 1_000, pushesPerSenderDay: 1_000, pushesPerRecipientDay: 1_000, joinedPushesPerRecipientDay: 1_000,
		unreadPushesPerRecipientDay: 1_000, unreadPushesPerDay: 1_000, subscriptionsPerUser: 4, coalesceSeconds: 60, joinedCoalesceSeconds: 600, ...overrides,
	});
	const code = (fn: () => unknown) => {
		try { fn(); } catch (error) { return error instanceof StoreError ? error.code : String(error); }
		return "none";
	};
	/** What a claim for `userId`, for `why`, in `roomId`, returns of each registration. */
	const claimed = (fixture: PushFixture, userId: string, why: number, roomId = "general", extra: { alert?: boolean; allowed?: (url: string) => boolean } = {}) =>
		fixture.push.claim({ senderId: "sender", roomId, candidates: [{ userId, reasons: why }], now: fixture.now(), ...extra });

	describe(`Push conformance: ${name}`, () => {
		it("claims a user's registration for a wake it asked for, with its keys, push_id, scopes and unread", async () => {
			await withFixture(policy(), (fixture) => {
				fixture.user("ada");
				fixture.push.register({ userId: "ada", url: "https://push.example.net/a", ...KEYS, pushId: "phone", now: fixture.now() });
				expect(claimed(fixture, "ada", mentions)).toEqual({
					subscriptions: [{ url: "https://push.example.net/a", userId: "ada", ...KEYS, pushId: "phone", reasons: mentions, unread: 1, counted: true }],
					skipped: 0,
				});
				expect(fixture.push.sentToday(fixture.now())).toBe(1);
			});
		});

		it("refuses a registration from an unknown user, or with a bad push_id or wake", async () => {
			await withFixture(policy(), (fixture) => {
				fixture.user("ada");
				expect(code(() => fixture.push.register({ userId: "nobody", url: "https://push.example.net/n", ...KEYS, now: fixture.now() }))).toBe("denied");
				expect(code(() => fixture.push.register({ userId: "ada", url: "https://push.example.net/a", ...KEYS, pushId: "not ok", now: fixture.now() }))).toBe("invalid_params");
				expect(code(() => fixture.push.register({ userId: "ada", url: "https://push.example.net/a", ...KEYS, wake: 64, now: fixture.now() }))).toBe("invalid_params");
				expect(claimed(fixture, "ada", mentions).subscriptions).toEqual([]);
			});
		});

		it("keeps one registration per endpoint, with its latest keys, and the most recent subscriptionsPerUser", async () => {
			await withFixture(policy({ subscriptionsPerUser: 2 }), (fixture) => {
				fixture.user("ada");
				for (const name of ["a", "b", "c"]) {
					fixture.push.register({ userId: "ada", url: `https://push.example.net/${name}`, ...KEYS, now: fixture.now() });
					fixture.advance(1_000);
				}
				fixture.push.register({ userId: "ada", url: "https://push.example.net/c", p256dh: "q".repeat(87), auth: KEYS.auth, now: fixture.now() });
				const rows = claimed(fixture, "ada", mentions).subscriptions;
				expect(rows.map((row) => [row.url, row.p256dh])).toEqual([["https://push.example.net/c", "q".repeat(87)], ["https://push.example.net/b", KEYS.p256dh]]);
			});
		});

		it("passes over registrations that do not wake for the reason, and those `allowed` refuses", async () => {
			await withFixture(policy(), (fixture) => {
				fixture.user("ada");
				fixture.push.register({ userId: "ada", url: "https://push.example.net/replies", ...KEYS, wake: replies, now: fixture.now() });
				expect(claimed(fixture, "ada", mentions).subscriptions).toEqual([]);
				fixture.advance(1_000);
				fixture.push.register({ userId: "ada", url: "https://push.retired.example/m", ...KEYS, wake: mentions | replies, now: fixture.now() });
				const rows = claimed(fixture, "ada", replies, "general", { allowed: (url) => url.startsWith("https://push.example.net/") }).subscriptions;
				expect(rows.map((row) => [row.url, row.reasons])).toEqual([["https://push.example.net/replies", replies]]);
			});
		});

		it("counts each user's live registrations, leaving out users with none and those past expiry", async () => {
			await withFixture(policy({ pushExpiryDays: 7 }), (fixture) => {
				fixture.user("ada");
				fixture.user("bob");
				fixture.user("cy");
				fixture.push.register({ userId: "bob", url: "https://push.example.net/bob/old", ...KEYS, now: fixture.now() });
				fixture.advance(8 * 86_400_000);
				for (const name of ["a", "b"]) fixture.push.register({ userId: "ada", url: `https://push.example.net/ada/${name}`, ...KEYS, now: fixture.now() });
				expect([...fixture.push.counts(["ada", "bob", "cy"], fixture.now())]).toEqual([["ada", 2]]);
				expect(fixture.push.counts([], fixture.now()).size).toBe(0);
			});
		});

		it("removes a registration, all of a user's, and a gone one only with the keys pushed to", async () => {
			await withFixture(policy(), (fixture) => {
				fixture.user("ada");
				fixture.user("bob");
				for (const userId of ["ada", "bob"]) {
					for (const name of ["a", "b"]) {
						fixture.push.register({ userId, url: `https://push.example.net/${userId}/${name}`, ...KEYS, now: fixture.now() });
						fixture.advance(1_000);
					}
				}
				fixture.push.remove({ userId: "ada", url: "https://push.example.net/ada/a", now: fixture.now() });
				expect(claimed(fixture, "ada", mentions, "r1").subscriptions.map((row) => row.url)).toEqual(["https://push.example.net/ada/b"]);
				fixture.push.clearSubscriptions("ada", fixture.now());
				expect(claimed(fixture, "ada", mentions, "r2").subscriptions).toEqual([]);
				fixture.push.forgetSubscriptions([
					{ userId: "bob", url: "https://push.example.net/bob/a", p256dh: "other" },
					{ userId: "bob", url: "https://push.example.net/bob/b", p256dh: KEYS.p256dh },
				], fixture.now());
				expect(claimed(fixture, "bob", mentions).subscriptions.map((row) => row.url)).toEqual(["https://push.example.net/bob/a"]);
			});
		});

		it("returns each registration's state: failing with why from a push that failed, kept when registered again, on again once a push succeeds", async () => {
			await withFixture(policy(), (fixture) => {
				fixture.user("ada");
				const url = "https://push.example.net/state";
				expect(fixture.push.register({ userId: "ada", url, ...KEYS, now: fixture.now() })).toEqual({ state: "on" });
				// Another subscription's keys are not this one's: its failure changes nothing.
				fixture.push.noteDeliveries({ failed: [{ userId: "ada", url, p256dh: "other", reason: "delivery: HTTP 500 from the push service" }] }, fixture.now());
				expect(fixture.push.register({ userId: "ada", url, ...KEYS, now: fixture.now() })).toEqual({ state: "on" });
				fixture.push.noteDeliveries({ failed: [{ userId: "ada", url, p256dh: KEYS.p256dh, reason: "delivery: HTTP 429 from the push service" }] }, fixture.now());
				const failing = { state: "failing", reason: "delivery: HTTP 429 from the push service" };
				expect(fixture.push.register({ userId: "ada", url, ...KEYS, now: fixture.now() })).toEqual(failing);
				// A claim carries it, so a push that succeeds can make it on again.
				expect(claimed(fixture, "ada", mentions).subscriptions.map((row) => row.failure)).toEqual(["delivery: HTTP 429 from the push service"]);
				// Registering again, new keys included, keeps the state (protocol §4.9.1).
				fixture.advance(1_000);
				expect(fixture.push.register({ userId: "ada", url, p256dh: "q".repeat(87), auth: KEYS.auth, now: fixture.now() })).toEqual(failing);
				fixture.push.noteDeliveries({ recovered: [{ userId: "ada", url, p256dh: "q".repeat(87) }] }, fixture.now());
				expect(fixture.push.register({ userId: "ada", url, p256dh: "q".repeat(87), auth: KEYS.auth, now: fixture.now() })).toEqual({ state: "on" });
			});
		});

		it("wakes a user for a room once within coalesceSeconds, but an alert is not held back", async () => {
			await withFixture(policy({ coalesceSeconds: 60 }), (fixture) => {
				fixture.user("ada");
				fixture.push.register({ userId: "ada", url: "https://push.example.net/a", ...KEYS, now: fixture.now() });
				expect(claimed(fixture, "ada", mentions).subscriptions.length).toBe(1);
				fixture.advance(30_000);
				expect(claimed(fixture, "ada", mentions).subscriptions).toEqual([]);
				expect(claimed(fixture, "ada", mentions, "elsewhere").subscriptions.length).toBe(1);
				const alert = claimed(fixture, "ada", mentions, "general", { alert: true }).subscriptions;
				expect(alert.map((row) => row.unread)).toEqual([undefined]);
				// The alert's wake counts for the window too.
				fixture.advance(61_000);
				expect(claimed(fixture, "ada", mentions).subscriptions.length).toBe(1);
			});
		});

		it("counts a user's unread up with each wake, and clears it", async () => {
			await withFixture(policy(), (fixture) => {
				fixture.user("ada");
				fixture.push.register({ userId: "ada", url: "https://push.example.net/a", ...KEYS, now: fixture.now() });
				expect(claimed(fixture, "ada", mentions, "r1").subscriptions.map((row) => row.unread)).toEqual([1]);
				expect(claimed(fixture, "ada", replies, "r2").subscriptions.map((row) => row.unread)).toEqual([2]);
				fixture.push.clearUnread("ada", fixture.now());
				expect(claimed(fixture, "ada", mentions, "r3").subscriptions.map((row) => row.unread)).toEqual([1]);
			});
		});

		it("keeps `joined` for moderators only, who wake for it in rooms they joined, without unread", async () => {
			await withFixture(policy(), (fixture) => {
				fixture.user("mod", ["mod"]);
				fixture.user("plain");
				fixture.push.register({ userId: "mod", url: "https://push.example.net/mod", ...KEYS, wake: mentions | joined, now: fixture.now() });
				fixture.advance(1_000);
				fixture.push.register({ userId: "plain", url: "https://push.example.net/plain", ...KEYS, wake: mentions | joined, now: fixture.now() });
				expect(fixture.push.joinedWakers(fixture.now())).toEqual(["mod"]);
				expect(claimed(fixture, "mod", joined).subscriptions.map((row) => [row.reasons, row.unread])).toEqual([[joined, undefined]]);
				expect(claimed(fixture, "mod", joined, "not-joined").subscriptions).toEqual([]);
				expect(claimed(fixture, "plain", joined).subscriptions).toEqual([]);
			});
		});

		it("claims a registration only `unread` selects for a count up, without the message, and carries the count to every registration with it", async () => {
			await withFixture(policy(), (fixture) => {
				fixture.user("mod", ["mod"]);
				fixture.push.register({ userId: "mod", url: "https://push.example.net/relay", ...KEYS, wake: unread, now: fixture.now() });
				fixture.advance(1_000);
				fixture.push.register({ userId: "mod", url: "https://push.example.net/joined", ...KEYS, wake: joined | unread, now: fixture.now() });
				fixture.advance(1_000);
				fixture.push.register({ userId: "mod", url: "https://push.example.net/mentions", ...KEYS, wake: mentions, now: fixture.now() });
				const rows = (why: number, roomId = "general", extra: { alert?: boolean } = {}) =>
					claimed(fixture, "mod", why, roomId, extra).subscriptions.map((row) => [row.url.split("/").pop(), row.reasons, row.unread, row.counted ?? false]);
				// A mention counts the count up: the relay gets it with reasons 0 (no message); `joined` does not select it.
				expect(rows(mentions, "r1").sort()).toEqual([["joined", 0, 1, true], ["mentions", mentions, 1, true], ["relay", 0, 1, true]]);
				// `joined` alone counts nothing: only the registration it selects, carrying the standing count, as it has `unread`.
				expect(rows(joined, "general")).toEqual([["joined", joined, 1, false]]);
				// An alert counts nothing either: only `mentions`, which has no `unread`, so no count.
				expect(rows(mentions, "r2", { alert: true })).toEqual([["mentions", mentions, undefined, false]]);
			});
		});

		it("claims pushes for a change of the count that is not a message's, charged to their own allowance, whole rounds only", async () => {
			await withFixture(policy({ unreadPushesPerRecipientDay: 5, pushesPerRecipientDay: 1 }), (fixture) => {
				fixture.user("ada");
				fixture.user("bob");
				fixture.push.register({ userId: "bob", url: "https://push.example.net/b", ...KEYS, wake: mentions, now: fixture.now() });
				expect(fixture.push.claimUnread({ userId: "bob", rounds: 1, now: fixture.now() })).toEqual({ subscriptions: [], holds: false, unread: 0, rounds: 0 });
				fixture.push.register({ userId: "ada", url: "https://push.example.net/a1", ...KEYS, wake: unread, now: fixture.now() });
				fixture.advance(1_000);
				fixture.push.register({ userId: "ada", url: "https://push.example.net/a2", ...KEYS, wake: mentions | unread, pushId: "two", now: fixture.now() });
				claimed(fixture, "ada", mentions, "r1");
				const first = fixture.push.claimUnread({ userId: "ada", rounds: 2, now: fixture.now() });
				expect([first.subscriptions.map((row) => [row.url, row.pushId]), first.holds, first.unread, first.rounds]).toEqual([[["https://push.example.net/a2", "two"], ["https://push.example.net/a1", undefined]], true, 1, 2]);
				// The day charged, and the whole rounds left on it.
				expect([first.day, first.left]).toEqual([new Date(fixture.now()).toISOString().slice(0, 10), 0]);
				// 4 of 5 spent: no whole round of two is left.
				expect(fixture.push.claimUnread({ userId: "ada", rounds: 1, now: fixture.now() }).rounds).toBe(0);
				// Its own allowance: the one the mention used (1, spent by it) did not stop these; the server counts all five.
				expect(fixture.push.sentToday(fixture.now())).toBe(5);
				// A registration PUSH_HOSTS refuses is passed over, but still held.
				expect(fixture.push.claimUnread({ userId: "ada", rounds: 1, allowed: () => false, now: fixture.now() })).toEqual({ subscriptions: [], holds: true, unread: 0, rounds: 0 });
				// Zeroing says whether there was a count.
				expect(fixture.push.clearUnread("ada", fixture.now())).toBe(true);
				expect(fixture.push.clearUnread("ada", fixture.now())).toBe(false);
			});
		});

		it("caps all users' pushes for changes of the count at the server's unreadPushesPerDay, leaving the rest of pushesPerDay to messages", async () => {
			await withFixture(policy({ unreadPushesPerDay: 3, pushesPerDay: 10 }), (fixture) => {
				for (const userId of ["ada", "bob"]) {
					fixture.user(userId);
					fixture.push.register({ userId, url: `https://push.example.net/${userId}`, ...KEYS, wake: mentions | unread, now: fixture.now() });
				}
				const roundsLeft = (userId: string, rounds: number) => {
					const claim = fixture.push.claimUnread({ userId, rounds, now: fixture.now() });
					return [claim.rounds, claim.left];
				};
				expect(roundsLeft("ada", 2)).toEqual([2, 1]);
				expect(roundsLeft("bob", 2)).toEqual([1, 0]);
				expect(fixture.push.claimUnread({ userId: "ada", rounds: 1, now: fixture.now() }).rounds).toBe(0);
				// Messages still have the server's other pushes.
				expect(claimed(fixture, "ada", mentions, "r1").subscriptions.length).toBe(1);
				expect(fixture.push.sentToday(fixture.now())).toBe(4);
			});
		});

		it("wakes at most wakesPerMessage users, and skips what the allowances leave out", async () => {
			await withFixture(policy({ wakesPerMessage: 1, pushesPerSenderDay: 2 }), (fixture) => {
				for (const userId of ["ada", "bob"]) {
					fixture.user(userId);
					fixture.push.register({ userId, url: `https://push.example.net/${userId}`, ...KEYS, now: fixture.now() });
					fixture.advance(1_000);
				}
				const candidates = [{ userId: "ada", reasons: mentions }, { userId: "bob", reasons: mentions }];
				const first = fixture.push.claim({ senderId: "sender", roomId: "r1", candidates, now: fixture.now() });
				expect(first.subscriptions.map((row) => row.userId)).toEqual(["ada"]);
				fixture.push.claim({ senderId: "sender", roomId: "r2", candidates, now: fixture.now() });
				const spent = fixture.push.claim({ senderId: "sender", roomId: "r3", candidates, now: fixture.now() });
				expect(spent.subscriptions).toEqual([]);
				expect(spent.skipped).toBe(2);
				expect(fixture.push.sentToday(fixture.now())).toBe(2);
			});
		});

		it("reads a held wake's message as it is now, and null for one unknown", async () => {
			await withFixture(policy(), (fixture) => {
				fixture.user("ada");
				const messageId = fixture.post("ada", "general", "hello");
				const message = fixture.push.message(messageId, fixture.now());
				expect([message?.message_id, message?.room_id, (message?.body as { text?: string } | undefined)?.text]).toEqual([messageId, "general", "hello"]);
				expect(fixture.push.message("no-such-message", fixture.now())).toBeNull();
			});
		});
	});
}
