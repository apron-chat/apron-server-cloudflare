import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { readFileSync } from "node:fs";
import { basename, delimiter, dirname } from "node:path";
import { defineConfig } from "vitest/config";

/**
 * The archives `npm run roundtrip` names (scripts/roundtrip.mjs), read here
 * since the Workers pool cannot read the host's files: ROUNDTRIP_SCENES, a
 * JSON object of name → text (a scene's name is its directory's, as in
 * scene.apron.chat's scenes/<name>/scene.jsonl), and ROUNDTRIP_ONLY to leave
 * the fixtures out.
 */
function roundtripScenes(): Record<string, string> {
	const paths = (process.env.ROUNDTRIP_SCENES ?? "").split(delimiter).filter(Boolean);
	if (!paths.length) return process.env.ROUNDTRIP_ONLY ? { ROUNDTRIP_ONLY: "true" } : {};
	const scenes: Record<string, string> = {};
	for (const path of paths) {
		const base = basename(path) === "scene.jsonl" ? basename(dirname(path)) : basename(path).replace(/\.jsonl$/, "");
		let name = base;
		for (let index = 2; name in scenes; index += 1) name = `${base}-${index}`;
		scenes[name] = readFileSync(path, "utf8");
	}
	return { ROUNDTRIP_SCENES: JSON.stringify(scenes), ...(process.env.ROUNDTRIP_ONLY ? { ROUNDTRIP_ONLY: "true" } : {}) };
}

/**
 * Test files that may share one Workers runtime (Vitest's `isolate: false`):
 * they never reach the server's one Durable Object (`DEMO` by OBJECT_NAME,
 * through SELF, test/helpers/socket or a stub), so what one leaves in storage
 * can't change another's result. Each other file gets a runtime and storage
 * of its own, which costs a fresh import of the whole Worker (over a second,
 * where these share one). A new file runs isolated until it is listed here;
 * list it only if it keeps to its own Durable Object names, tables and keys,
 * and restores any timers or mocks it changes.
 */
const SHARED_RUNTIME = [
	"packages/archive/test/codec.test.ts",
	"packages/archive/test/export.test.ts",
	"packages/archive/test/format.test.ts",
	"packages/archive/test/ids.test.ts",
	"packages/archive/test/plan-parity.test.ts",
	"packages/archive/test/plan.test.ts",
	"packages/archive/test/replay.test.ts",
	"packages/archive/test/stream.test.ts",
	"packages/archive/test/validate.test.ts",
	"test/active-users.test.ts",
	"test/budget-guard.test.ts",
	"test/budget-ledger.test.ts",
	"test/burn.test.ts",
	"test/config-ip-frame.test.ts",
	"test/content/body.test.ts",
	"test/content/embeds.test.ts",
	"test/content/emoji.test.ts",
	"test/content/media.test.ts",
	"test/content/names.test.ts",
	"test/content/policy.test.ts",
	"test/content/snapshot.test.ts",
	"test/content/user.test.ts",
	"test/deadline.test.ts",
	"test/email.test.ts",
	"test/external-helpers.test.ts",
	"test/history.integration.test.ts",
	"test/history/backup-size.test.ts",
	"test/history/blob-store.test.ts",
	"test/history/chain.test.ts",
	"test/history/config.test.ts",
	"test/history/export-import.test.ts",
	"test/history/records.test.ts",
	"test/history/roundtrip.integration.test.ts",
	"test/history/schedule.test.ts",
	"test/history/stall.test.ts",
	"test/history/store-restore.integration.test.ts",
	"test/history/streaming-import.integration.test.ts",
	"test/history/streaming-import.test.ts",
	"test/history/tiers.test.ts",
	"test/limiter-cache.test.ts",
	"test/limiter.test.ts",
	"test/live-text-cost.integration.test.ts",
	"test/live-text-slots.integration.test.ts",
	"test/live-text.test.ts",
	"test/lobby-store.test.ts",
	"test/maintenance.integration.test.ts",
	"test/merge-store.integration.test.ts",
	"test/metrics.test.ts",
	"test/mutations.test.ts",
	"test/notify.test.ts",
	"test/oauth.test.ts",
	"test/presence.test.ts",
	"test/private-rooms.test.ts",
	"test/refusals.test.ts",
	"test/room-caps.integration.test.ts",
	"test/settled-meta.test.ts",
	"test/stalls.test.ts",
	"test/store/history-state.test.ts",
	"test/store/operation-names.test.ts",
	"test/store/push.test.ts",
	"test/store/table-ownership.test.ts",
	"test/trusted-federation-vectors.test.ts",
	"test/upload-token.test.ts",
	"test/webhook.test.ts",
	"test/webpush.test.ts",
];

/**
 * Prebundled for the tests, as `wrangler deploy` bundles them for production:
 * loaded as hundreds of modules, viem alone took about 2.5 s of each isolated
 * test file's start. ox, under viem, names `node:worker_threads` in a path the
 * Worker never takes, so Node's built-in modules stay outside the bundle.
 */
const PREBUNDLED = ["viem", "viem/actions", "viem/chains", "viem/ens", "viem/siwe", "@simplewebauthn/server"];

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.toml" },
			// Pin the feature switches whatever the plan's defaults. Most suites use
			// guests as convenient posters; test/read-only-guests turns this off to
			// cover guests that only read. Suites that cover typing turn it on.
			// Uploads are on, served from a stand-in media origin, and so is live text. Push is on with a
			// test-only VAPID key pair and a stand-in push service; nothing is pushed
			// unless a test registers a subscription and mentions its user.
			miniflare: {
				// Every suite's sockets reach the Worker from one location, so the
				// shared location limit would couple unrelated tests. Raise it here;
				// test/admission.integration.test.ts covers it with a stand-in.
				ratelimits: {
					LOCATION_ATTEMPTS: { namespace_id: "73007", simple: { limit: 1_000_000, period: 60 } },
					LIVE_READS: { namespace_id: "73009", simple: { limit: 1_000_000, period: 60 } },
				},
				bindings: {
					GUEST_POSTING: "true",
					// Off by default (src/config.ts); on here, to exercise the passkey page's signal.
					AUTH_PASSKEY_SIGNAL_UNKNOWN: "true",
					ACTIVITY: "false",
					MEDIA_ORIGIN: "https://media.test",
					// As if the media host's apron_media_nosniff rule were on: attachments may be text.
					MEDIA_NOSNIFF: "true",
					PUBLIC_ORIGIN: "https://demo.test",
					// ext:remote is on (shared rooms and mirrors); test/remote-off.integration and test/remote.integration check it off.
					REMOTE_SELF: "wss://demo.test/ws",
					UPLOAD_SIGNING_KEY: "test-upload-signing-key-0123456789abcdef",
					VAPID_PUBLIC_KEY: "BDiU8ZnLVhCayOIihLkro6Di0XjZW7iK59umfbY--JzLTzNbhd94tTuBsIzrhXljFDqw5xn8gLqahSsSPDCauDM",
					VAPID_PRIVATE_KEY: "64gdTp6zfZqSbwXmh7xaMx-kTVi4S34yCZxCZ2QT954",
					VAPID_SUBJECT: "mailto:push-test@example.com",
					PUSH_HOSTS: "push.example.net",
					// Wakes push at once; the suites that cover the wait set one.
					PUSH_DELAY_SECONDS: "0",
					// Push kind `webhook` (a test-only Ed25519 seed): nothing is called unless a test registers a bot's webhook.
					WEBHOOK_SIGNING_KEY: "whsk_AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=",
					// Live text (on with PUBLIC_ORIGIN and UPLOAD_SIGNING_KEY) with tiny
					// time limits, so test/live-text.integration.test.ts sees them end.
					LIVE_TEXT_MAX_SECONDS: "2",
					LIVE_TEXT_MODERATOR_MAX_SECONDS: "3",
					LIVE_TEXT_WRITE_WINDOW_SECONDS: "3",
					// The property tests' replay and soak switches (test/history/chain.test.ts),
					// from the shell: HISTORY_SEED=… HISTORY_PATH=… or HISTORY_RUNS=… npx vitest run.
					...Object.fromEntries(["HISTORY_SEED", "HISTORY_PATH", "HISTORY_RUNS"].flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : []))),
					// The scene round trip's extra archives (scripts/roundtrip.mjs).
					...roundtripScenes(),
				},
			},
		}),
	],
	test: {
		deps: { optimizer: { ssr: { enabled: true, include: PREBUNDLED, rolldownOptions: { external: [/^node:/] } } } },
		projects: [
			{ extends: true, test: { name: "shared", include: SHARED_RUNTIME, isolate: false } },
			{ extends: true, test: { name: "isolated", include: ["test/**/*.test.ts", "packages/*/test/**/*.test.ts"], exclude: SHARED_RUNTIME } },
		],
	},
});
