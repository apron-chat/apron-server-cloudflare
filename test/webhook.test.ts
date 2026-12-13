import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig } from "../src/config";
import { storedFilters, storedReason } from "../src/store/webhooks";
import { pushFiltersParam, reactionChangeSelected } from "../src/index";
import {
	base64Decode, base64Encode, checkVerificationResponse, describeOutcome, framesAllowed, importWebhookSigningKey, newWebhookId, parseWebhookSigningKeys, postWebhook, retryDelay, signWebhook,
	signWebhookToken, verificationResponse, verifyWebhookSignature, verifyWebhookToken, webhookRoomTag, webhookTokenNamesRoom, WEBHOOK_LIMITS, WEBHOOK_TOKEN_MAX_CHARS, WEBHOOK_TOKEN_PREFIX,
} from "../src/webhook";

// The asymmetric (`v2a`) test vectors of the Standard Webhooks spec and of its
// endpoint verification extension, which the official JavaScript library's
// tests (libraries/javascript/src/webhook.test.ts) use too.
const SECRET = "whsk_4uKPjji/dhB8w6GW3YYDnIMYvXcdHrvH6lidTr4Z+EY=";
const PUBLIC = "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=";
const ENDPOINT = "ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb";
const MSG = "msg_2KWPBgLlAfxdpx2AI54pPJ85f4W";
const TIMESTAMP = 1674087231;
const PAYLOAD = `{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z","data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}`;
const SIGNATURE = "v2a,kG9XaxZjAEpKB8KeQQb5G1Xp73YH5Rf5gxoWe7cg1kYMiyspdtZXe9w+dAwKeOurAwxfqmlOG/QR4m9s37DzAg==";
const CHALLENGE = "0njH7N3kV5eXPB+/eh+eoA2Ahvz2JgNp0iC/BLOl6yM=";
const CHALLENGE_RESPONSE = "v2a,t0RDFhzk7OtVzgvMsjuXnodSWuby2BVX+zPqw2/ksUk=";
const OTHER = `whsk_${base64Encode(new Uint8Array(32).fill(7))}`;

describe("Standard Webhooks v2a", () => {
	it("derives the spec's public key and signs its vector", async () => {
		const key = await importWebhookSigningKey(SECRET);
		expect(key.publicText).toBe(PUBLIC);
		expect(await signWebhook([key], ENDPOINT, MSG, TIMESTAMP, PAYLOAD)).toBe(SIGNATURE);
		expect(await verifyWebhookSignature([key.publicKey], ENDPOINT, MSG, TIMESTAMP, PAYLOAD, SIGNATURE)).toBe(true);
		// Another endpoint, message, time or body fails.
		expect(await verifyWebhookSignature([key.publicKey], "ep_other", MSG, TIMESTAMP, PAYLOAD, SIGNATURE)).toBe(false);
		expect(await verifyWebhookSignature([key.publicKey], ENDPOINT, MSG, TIMESTAMP + 1, PAYLOAD, SIGNATURE)).toBe(false);
		expect(await verifyWebhookSignature([key.publicKey], ENDPOINT, MSG, TIMESTAMP, `${PAYLOAD} `, SIGNATURE)).toBe(false);
	});

	it("signs with each key while they rotate, space separated", async () => {
		const [current, previous] = await Promise.all([importWebhookSigningKey(OTHER), importWebhookSigningKey(SECRET)]);
		const header = await signWebhook([current, previous], ENDPOINT, MSG, TIMESTAMP, PAYLOAD);
		expect(header.split(" ")).toHaveLength(2);
		expect(header.split(" ")[1]).toBe(SIGNATURE);
		expect(await verifyWebhookSignature([previous.publicKey], ENDPOINT, MSG, TIMESTAMP, PAYLOAD, header)).toBe(true);
		expect(await verifyWebhookSignature([current.publicKey], ENDPOINT, MSG, TIMESTAMP, PAYLOAD, header)).toBe(true);
		await expect(signWebhook([current], "ep.dot", MSG, TIMESTAMP, PAYLOAD)).rejects.toThrow();
	});

	it("answers and checks the endpoint verification vector", async () => {
		const key = await importWebhookSigningKey(SECRET);
		const publicKey = base64Decode(PUBLIC.slice(5))!;
		expect(await verificationResponse(publicKey, ENDPOINT, CHALLENGE)).toBe(CHALLENGE_RESPONSE);
		expect(await checkVerificationResponse([key], ENDPOINT, CHALLENGE, CHALLENGE_RESPONSE)).toBe(true);
		const other = await importWebhookSigningKey(OTHER);
		// Any active key passes; a wrong endpoint, a list, an echo, or none fails.
		expect(await checkVerificationResponse([other, key], ENDPOINT, CHALLENGE, CHALLENGE_RESPONSE)).toBe(true);
		expect(await checkVerificationResponse([key], "ep_other", CHALLENGE, CHALLENGE_RESPONSE)).toBe(false);
		expect(await checkVerificationResponse([key], ENDPOINT, CHALLENGE, `${CHALLENGE_RESPONSE} ${CHALLENGE_RESPONSE}`)).toBe(false);
		expect(await checkVerificationResponse([key], ENDPOINT, CHALLENGE, CHALLENGE)).toBe(false);
		expect(await checkVerificationResponse([key], ENDPOINT, CHALLENGE, null)).toBe(false);
	});

	it("parses WEBHOOK_SIGNING_KEY as whsk_ keys only", () => {
		expect(parseWebhookSigningKeys(` ${SECRET}, ${OTHER} `)).toEqual([SECRET, OTHER]);
		for (const raw of ["", "whsk_", `whsk_${base64Encode(new Uint8Array(31))}`, PUBLIC, `${SECRET} ${SECRET}`, `${SECRET} ${OTHER} ${SECRET.slice(0, -2)}x= ${OTHER}`]) {
			expect(() => parseWebhookSigningKeys(raw), raw).toThrow();
		}
	});

	it("makes IDs without a dot", () => {
		for (let index = 0; index < 50; index++) {
			expect(newWebhookId("wh_")).toMatch(/^wh_[A-Za-z0-9_-]{16}$/);
			expect(newWebhookId("msg_")).toMatch(/^msg_[A-Za-z0-9_-]{16}$/);
		}
	});

	it("honours Retry-After within bounds only", () => {
		expect(retryDelay({ status: 503, challengeResponse: null }, 0)).toBe(5_000);
		expect(retryDelay({ status: 503, challengeResponse: null, retryAfterMs: 20_000 }, 0)).toBe(20_000);
		expect(retryDelay({ status: 429, challengeResponse: null, retryAfterMs: 3_600_000 }, 0)).toBeUndefined();
		expect(retryDelay({ status: 503, challengeResponse: null }, 2)).toBeUndefined();
	});
});

describe("call tokens", () => {
	it("signs a grant, checks it until it expires, and refuses any change", async () => {
		const key = await importWebhookSigningKey(SECRET);
		const other = await importWebhookSigningKey(OTHER);
		const now = 1_800_000_000_000;
		const grant = { userId: "bot_ada", createdMs: 1_700_000_000_123, expiresMs: now + 900_000, roomTags: [] };
		const token = await signWebhookToken(key, grant);
		expect(token.startsWith(WEBHOOK_TOKEN_PREFIX)).toBe(true);
		expect(token.length).toBeLessThanOrEqual(256);
		expect(await verifyWebhookToken([key], token, now)).toEqual(grant);
		// A rotated-out key still checks it; an unknown key does not.
		expect(await verifyWebhookToken([other, key], token, now)).toEqual(grant);
		expect(await verifyWebhookToken([other], token, now)).toBeNull();
		expect(await verifyWebhookToken([key], token, grant.expiresMs)).toBeNull();
		const parts = token.slice(WEBHOOK_TOKEN_PREFIX.length).split(".");
		expect(parts).toHaveLength(5);
		const forged = [btoa("bot_eve").replace(/=+$/, ""), ...parts.slice(1)].join(".");
		expect(await verifyWebhookToken([key], WEBHOOK_TOKEN_PREFIX + forged, now)).toBeNull();
		const later = [parts[0], parts[1], String(grant.expiresMs + 1), ...parts.slice(3)].join(".");
		expect(await verifyWebhookToken([key], WEBHOOK_TOKEN_PREFIX + later, now)).toBeNull();
		expect(await verifyWebhookToken([key], `apron_bot_${parts.join(".")}`, now)).toBeNull();
		// A user_id with other characters round-trips.
		const odd = { ...grant, userId: "bot_ünïcode-π" };
		expect(await verifyWebhookToken([key], await signWebhookToken(key, odd), now)).toEqual(odd);
	});

	it("names the rooms of the call's messages, each in a short tag only the server makes, and no other room", async () => {
		const key = await importWebhookSigningKey(SECRET);
		const other = await importWebhookSigningKey(OTHER);
		const now = 1_800_000_000_000;
		const base = { userId: `bot_${"a".repeat(60)}`, createdMs: 1_700_000_000_123, expiresMs: now + 900_000 };
		// As many rooms as a call has messages, each with an ID of the longest kind: still a short token.
		const roomIds = Array.from({ length: 20 }, (_, index) => `${String(index).padStart(2, "0")}${"r".repeat(62)}`);
		const token = await signWebhookToken(key, { ...base, roomIds: [...roomIds, roomIds[0]] });
		expect(token.length).toBeLessThanOrEqual(WEBHOOK_TOKEN_MAX_CHARS);
		const grant = (await verifyWebhookToken([key], token, now))!;
		expect(grant.roomTags).toHaveLength(20);
		expect(grant.roomTags).toEqual(await Promise.all(roomIds.map((roomId) => webhookRoomTag(key, roomId))));
		for (const roomId of roomIds) expect(await webhookTokenNamesRoom([key], grant.roomTags, roomId)).toBe(true);
		expect(await webhookTokenNamesRoom([key], grant.roomTags, "general")).toBe(false);
		// Another key's tags are other tags.
		expect(await webhookTokenNamesRoom([other], grant.roomTags, roomIds[0])).toBe(false);
		expect(await webhookTokenNamesRoom([other, key], grant.roomTags, roomIds[0])).toBe(true);
		// The tags are signed: one changed, added or dropped is a token that does not verify.
		const parts = token.slice(WEBHOOK_TOKEN_PREFIX.length).split(".");
		const generalTag = await webhookRoomTag(key, "general");
		for (const rooms of [`${generalTag}${parts[3].slice(8)}`, `${parts[3]}${generalTag}`, parts[3].slice(8), ""]) {
			expect(await verifyWebhookToken([key], WEBHOOK_TOKEN_PREFIX + [...parts.slice(0, 3), rooms, parts[4]].join("."), now)).toBeNull();
		}
		// Past MAX_WEBHOOK_TOKEN_ROOMS rooms, no token.
		await expect(signWebhookToken(key, { ...base, roomIds: [...roomIds, "one_more"] })).rejects.toThrow();
		// Rooms not a whole number of tags are not a token.
		expect(await verifyWebhookToken([key], WEBHOOK_TOKEN_PREFIX + [...parts.slice(0, 3), "AAAA", parts[4]].join("."), now)).toBeNull();
	});
});

describe("WEBHOOK_DEV_URLS", () => {
	const base = { NODE_ENV: "test" };

	it("is empty by default, and lists loopback prefixes only", () => {
		expect(loadConfig(base).webhookDevUrls).toEqual([]);
		expect(loadConfig({ ...base, WEBHOOK_DEV_URLS: "" }).webhookDevUrls).toEqual([]);
		expect(loadConfig({ ...base, WEBHOOK_DEV_URLS: "http://localhost:8787/, https://127.0.0.1:9000/hooks/ http://[::1]:1/" }).webhookDevUrls)
			.toEqual(["http://localhost:8787/", "https://127.0.0.1:9000/hooks/", "http://[::1]:1/"]);
		// No path is the root path.
		expect(loadConfig({ ...base, WEBHOOK_DEV_URLS: "http://LOCALHOST:8787" }).webhookDevUrls).toEqual(["http://localhost:8787/"]);
		for (const bad of ["https://bot.example/", "http://10.0.0.1/", "http://localhost.example/", "ftp://localhost/", "http://localhost:8787/apron", "http://u:p@localhost/", "http://localhost/?q", "not a url"]) {
			expect(() => loadConfig({ ...base, WEBHOOK_DEV_URLS: bad }), bad).toThrow(ConfigError);
		}
	});
});

describe("a registration's reason (protocol §4.9.1)", () => {
	it("says what failed, then `: ` and why, so a program can split it at the first `: `", () => {
		expect(describeOutcome({ status: 503, challengeResponse: null }, "delivery")).toBe("delivery: HTTP 503 from the URL");
		expect(describeOutcome({ status: 0, challengeResponse: null, error: "no answer within 30 seconds" }, "verification")).toBe("verification: no answer within 30 seconds");
		expect(describeOutcome({ status: 0, challengeResponse: null, error: "could not connect to the URL" }, "delivery")).toBe("delivery: could not connect to the URL");
		expect(describeOutcome({ status: 301, challengeResponse: null }, "delivery")).toBe("delivery: HTTP 301 from the URL, a redirect, which is not followed");
		for (const reason of ["delivery: HTTP 503 from the URL", "verification: no answer within 30 seconds"]) {
			const [subject, why] = [reason.slice(0, reason.indexOf(": ")), reason.slice(reason.indexOf(": ") + 2)];
			expect(["delivery", "verification"]).toContain(subject);
			expect(why).not.toMatch(/^\d{4}-/);
		}
	});

	it("reads rows earlier code wrote: no time, the new subjects, and no frame failures", () => {
		expect(storedReason("2026-11-30T12:00:00.000Z call failed: HTTP 503")).toBe("delivery: HTTP 503");
		expect(storedReason("2026-11-30T12:00:00.000Z verification failed: no answer within 30 seconds")).toBe("verification: no answer within 30 seconds");
		expect(storedReason("2026-11-30T12:00:00.000Z frame 2 failed: A webhook token may only post")).toBe("");
		expect(storedReason("2026-11-30T12:00:00.000Z only the first 40 frames of an answer run")).toBe("");
		expect(storedReason("delivery: HTTP 404 from the URL")).toBe("delivery: HTTP 404 from the URL");
	});
});

describe("frames a response may run (protocol §4.9.4)", () => {
	it("are at least 40, and two for each message the call carries", () => {
		expect(framesAllowed(0)).toBe(40);
		expect(framesAllowed(1)).toBe(40);
		expect(framesAllowed(20)).toBe(40);
		expect(framesAllowed(21)).toBe(42);
		expect(framesAllowed(25)).toBe(50);
	});
});

describe("a response's body (protocol §4.9.4)", () => {
	afterEach(() => { vi.restoreAllMocks(); });

	/** The body postWebhook reads from a 200 that answers with `body`, sent in 64 KiB chunks. */
	async function read(body: string): Promise<string | undefined> {
		const bytes = new TextEncoder().encode(body);
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new ReadableStream({
			start(controller) {
				for (let offset = 0; offset < bytes.length; offset += 65_536) controller.enqueue(bytes.slice(offset, offset + 65_536));
				controller.close();
			},
		}), { status: 200 }));
		const keys = [await importWebhookSigningKey(SECRET)];
		return (await postWebhook({ url: "https://bot.example/apron", endpointId: ENDPOINT, msgId: MSG, body: "{}", keys, nowMs: Date.now(), readBody: true })).body;
	}

	const frame = '{"method": "activity", "params": {"room_id": "general", "typing": true}}';

	it("drops the line a cut at its size limit runs through, rather than reading it as a line that is not a frame", async () => {
		const limit = WEBHOOK_LIMITS.responseBytes;
		const whole = `${frame}\n`.repeat(Math.floor(limit / (frame.length + 1)));
		// Whole lines, then one the cut runs through, and more past it.
		const cut = await read(`${whole}{"method": "message", "params": {"body": {"text": "${"x".repeat(1_000)}"}}}\n${frame}\n`);
		expect(cut).toBe(whole);
		// A body that ends within the limit, with or without a last newline, is read whole.
		expect(await read(`${frame}\n${frame}`)).toBe(`${frame}\n${frame}`);
		const exact = `${"x".repeat(limit - frame.length - 1)}\n${frame}`;
		expect(new TextEncoder().encode(exact).byteLength).toBe(limit);
		expect(await read(exact)).toBe(exact);
		// A single line past the limit leaves nothing.
		expect(await read(`{"method": "x", "params": {"pad": "${"y".repeat(limit)}"}}`)).toBe("");
	});
});

describe("filters of a push registration (extension ext:push_filters)", () => {
	const filters = (value: unknown, kind: "webpush" | "webhook" = "webhook") => pushFiltersParam({ ext: { push_filters: value } }, kind);
	const refusal = (value: unknown, kind: "webpush" | "webhook" = "webhook") => {
		try {
			filters(value, kind);
		} catch (error) {
			return error as { name: string; message: string };
		}
		throw new Error("not refused");
	};

	it("reads the filters of the trigger reactions: emojis kept as a reaction set keeps them, and all_public_rooms", () => {
		expect(pushFiltersParam({}, "webhook")).toBeUndefined();
		expect(pushFiltersParam({ ext: { other: true } }, "webhook")).toBeUndefined();
		expect(filters({})).toEqual({});
		// Kept with no filter in it, so a registration without the trigger is refused (registerWebhook); the store keeps none.
		expect(filters({ reactions: {} })).toEqual({ reactions: {} });
		expect(filters({ reactions: { all_public_rooms: false } })).toEqual({ reactions: {} });
		// An `ext` that is not an object holds no extension's fields: ignored, for either kind.
		for (const ext of ["x", ["push_filters"], 1, null]) {
			expect(pushFiltersParam({ ext }, "webhook")).toBeUndefined();
			expect(pushFiltersParam({ ext }, "webpush")).toBeUndefined();
		}
		expect(filters({ reactions: { all_public_rooms: true } })).toEqual({ reactions: { all_public_rooms: true } });
		// Fully qualified, as §4.7 keeps a set; entries that differ only in U+FE0F are one.
		expect(filters({ reactions: { emojis: ["🐛", "❤", "❤\u{FE0F}", ":party:"] } })).toEqual({ reactions: { emojis: ["🐛", "❤\u{FE0F}", ":party:"] } });
		expect(filters({ reactions: { emojis: ["📣"], emojis_on_mine: ["👍", "❤"] } })).toEqual({ reactions: { emojis: ["📣"], emojis_on_mine: ["👍", "❤\u{FE0F}"] } });
	});

	it("fails a registration with a filter it does not apply, an unknown one included, as invalid_params", () => {
		expect(refusal({ mentions: {} })).toEqual({ name: "invalid_params", message: "ext.push_filters.mentions is not a filter that this server applies" });
		expect(refusal({ reactions: { since: "1" } })).toEqual({ name: "invalid_params", message: "ext.push_filters.reactions.since is not a filter that this server applies" });
		expect(refusal({ "ext:x": {} }).message).toBe("ext.push_filters.ext:x is not a filter that this server applies");
		expect(refusal({ "a b": {} }).message).toBe("ext.push_filters.… is not a filter that this server applies");
		// Web push has no trigger reactions here, so none of its filters apply.
		expect(refusal({ reactions: { emojis: ["🐛"] } }, "webpush")).toEqual({ name: "invalid_params", message: "ext.push_filters.reactions is not a filter that this server applies to webpush" });
		expect(refusal({ reactions: {} }, "webpush")).toEqual({ name: "invalid_params", message: "ext.push_filters.reactions is not a filter that this server applies to webpush" });
		expect(filters({}, "webpush")).toEqual({});
		expect(refusal("all").name).toBe("invalid_params");
		expect(refusal({ reactions: [] }).name).toBe("invalid_params");
		expect(refusal({ reactions: { all_public_rooms: "yes" } }).name).toBe("invalid_params");
		expect(refusal({ reactions: { emojis: "🐛" } }).name).toBe("invalid_params");
		expect(refusal({ reactions: { emojis: [""] } }).name).toBe("invalid_params");
		// At least one emoji: an empty list would select nothing.
		expect(refusal({ reactions: { emojis: [] } })).toEqual({ name: "invalid_params", message: "ext.push_filters.reactions.emojis must list at least one emoji" });
		expect(refusal({ reactions: { emojis_on_mine: [] } })).toEqual({ name: "invalid_params", message: "ext.push_filters.reactions.emojis_on_mine must list at least one emoji" });
		expect(refusal({ reactions: { emojis_on_mine: "👍" } }).name).toBe("invalid_params");
		expect(refusal({ reactions: { emojis: ["a\u0007"] } }).name).toBe("invalid_params");
		expect(refusal({ reactions: { emojis: ["x".repeat(65)] } }).name).toBe("too_large");
		// As many as a reaction set holds.
		expect(filters({ reactions: { emojis: Array.from({ length: 16 }, (_, index) => `:e${index}:`) } })?.reactions?.emojis).toHaveLength(16);
		expect(refusal({ reactions: { emojis: Array.from({ length: 17 }, (_, index) => `:e${index}:`) } }).name).toBe("denied");
	});

	it("selects only a change that adds or removes one of emojis, compared without U+FE0F", () => {
		const bug = { reactions: { emojis: ["🐛"] } };
		expect(reactionChangeSelected(undefined, [], ["👍"], false)).toBe(true);
		expect(reactionChangeSelected({ reactions: { all_public_rooms: true } }, ["👍"], [], false)).toBe(true);
		expect(reactionChangeSelected(bug, ["👍"], ["👍", "🐛"], false)).toBe(true);
		expect(reactionChangeSelected(bug, ["👍", "🐛"], ["🐛"], false)).toBe(false);
		expect(reactionChangeSelected(bug, ["👍", "🐛"], ["👍"], false)).toBe(true);
		expect(reactionChangeSelected(bug, [], ["👍"], false)).toBe(false);
		const heart = { reactions: { emojis: ["❤"] } };
		expect(reactionChangeSelected(heart, [], ["❤\u{FE0F}"], false)).toBe(true);
		expect(reactionChangeSelected({ reactions: { emojis: ["❤\u{FE0F}"] } }, ["❤"], [], false)).toBe(true);
		// Only U+FE0F is left out (§4.7): a skin tone is another emoji.
		expect(reactionChangeSelected({ reactions: { emojis: ["👍"] } }, [], ["👍🏽"], false)).toBe(false);
		expect(reactionChangeSelected({ reactions: { emojis: ["👍🏽"] } }, ["👍🏽"], ["👍"], false)).toBe(true);
		// The same emoji with and without U+FE0F is no change.
		expect(reactionChangeSelected(heart, ["❤"], ["❤\u{FE0F}", "👍"], false)).toBe(false);
	});

	it("selects a change of one of emojis_on_mine only on the account's own message, and either filter's with both", () => {
		const consent = { reactions: { emojis_on_mine: ["👍", "❤"] } };
		expect(reactionChangeSelected(consent, [], ["👍"], true)).toBe(true);
		expect(reactionChangeSelected(consent, [], ["👍"], false)).toBe(false);
		expect(reactionChangeSelected(consent, ["❤"], [], true)).toBe(true);
		expect(reactionChangeSelected(consent, [], ["🎉"], true)).toBe(false);
		const both = { reactions: { emojis: ["📣"], emojis_on_mine: ["👍"] } };
		expect(reactionChangeSelected(both, [], ["📣"], false)).toBe(true);
		expect(reactionChangeSelected(both, [], ["📣"], true)).toBe(true);
		expect(reactionChangeSelected(both, [], ["👍"], false)).toBe(false);
		expect(reactionChangeSelected(both, ["📣"], ["📣", "👍"], true)).toBe(true);
		expect(reactionChangeSelected(both, ["👍"], ["👍", "🎉"], true)).toBe(false);
	});

	it("reads stored filters back, leaving out what it does not apply", () => {
		expect(storedFilters("")).toBeUndefined();
		expect(storedFilters("not json")).toBeUndefined();
		expect(storedFilters('{"reactions":{"emojis":["🐛"],"all_public_rooms":true}}')).toEqual({ reactions: { emojis: ["🐛"], all_public_rooms: true } });
		expect(storedFilters('{"reactions":{"emojis_on_mine":["👍",1],"all_public_rooms":true}}')).toEqual({ reactions: { emojis_on_mine: ["👍"], all_public_rooms: true } });
		expect(storedFilters('{"reactions":{"all_public_rooms":false,"x":1}}')).toBeUndefined();
		expect(storedFilters('{"mentions":{}}')).toBeUndefined();
	});
});
