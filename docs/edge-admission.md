# Edge admission and quota exhaustion

On Workers Free, the plan's hard quotas, rather than application counters,
prevent Workers/SQLite DO overage charges. On Workers Paid, included usage is
not a spending cap: requests these rules block at the edge never invoke the
Worker and are not billed as Worker requests, which makes the rules the first
line against billed abuse traffic there. This policy reduces abuse and
preserves capacity where possible; distributed attacks can still exhaust a
day's allowance.

## Applying the generated rules

Edit limits in the selected plan file under `src/plans/`, then run
`npm run budget:generate` and review
[`edge-rules.generated.json`](edge-rules.generated.json). The server hostname
is read from the production Wrangler custom domain, and, for a plan with
uploads, the media hostname from its `MEDIA_ORIGIN`; where its `AUTH_PASSKEY_RP_ID` is
that same hostname, the rules let passkey related origins through. With
[Previews](guide.md#previews), a custom domain with `previews_enabled`
(`previews.apron.chat`), every rule scoped to the server hostname also covers
the Preview hosts (`ends_with(http.host, ".previews.apron.chat")`), letting
through on them what the `previews` block serves, so a Preview is no less
protected than production. This file
contains rule definitions grouped by phase; it is not a payload for replacing
an entire zone ruleset.

During an authorized deployment:

1. Verify the account's Workers plan matches `PLAN` in `src/budget.ts`, the zone's WAF capabilities,
   available rule slots, and existing rules/Skip actions. Keep HTTP DDoS protection
   enabled. Do not enable a paid feature to install these rules.
2. Add or update `apron_invalid_request` in the zone's custom-rule phase using
   the generated expression and Block action. It is scoped to the server hostname
   and rejects unsupported paths, non-GET requests, and missing/non-WebSocket
   Upgrade headers, except for the explicit `apron_connection_status=1` HTTP
   diagnostic probe, with uploads or live text, `write_url` requests (`PUT`
   and `OPTIONS` on `/w/`), with live text the reads of a live `url`
   (`GET`, `HEAD` and `OPTIONS` on `/live/`), and where `AUTH_PASSKEY_RP_ID` is the
   server hostname, `GET` and `HEAD` of `/.well-known/webauthn`, the
   passkey [related origins](guide.md#passkeys-on-your-own-server), and
   where the server hostname is `AUTH_PASSKEY_RP_ID` or under it with `AUTH_PASSKEY_PAGE` on
   (the default, unless `AUTH_PASSKEY` is off), the [passkey page](policy.md#passkey-page)
   (`GET /passkey`, and `POST` of `/passkey/begin` and `/passkey/finish`),
   which the rule lets through as `GET`, `HEAD` and `POST` of all three. With
   `AUTH_EXTERNAL` it also lets through `GET`, `HEAD`, `POST` and `OPTIONS`
   of every path under `/oauth/`, of `/.well-known/oauth-authorization-server`
   and of `/oauth-client-metadata.json` (the Bluesky client metadata, at the
   conventional path, so that Bluesky's page names the client by its host):
   `/oauth/` by prefix rather than path by path, so turning `AUTH_SIWE` or
   `AUTH_BLUESKY` on or off needs no change to the rule. The Worker answers
   a sign-in path or method it doesn't serve with a 404 or 405, before any
   limiter or storage read: a billed request, and no more. Under the same
   prefix, `/oauth/wallet-connect.js` (the sign-in page's WalletConnect
   script, `AUTH_SIWE_WALLETCONNECT_PROJECT_ID`) is a static asset, which
   Cloudflare serves before the Worker: no Worker request. With `REMOTE_SELF` (extension
   `ext:remote`), it lets through `POST` of `/remote/wake/<key>`, an owner's
   webhook call for this server's mirror rooms. With Previews, the same rule
   covers the Preview hosts, each host with what its own configuration
   serves, what both let through listed once: both turn `AUTH_EXTERNAL` on, so
   both let the sign-in paths through, and the Preview hosts, which have
   no uploads or live text, never let `/w/` or `/live/` through. Both share one rule, as a Free zone has five custom rules. The
   sign-in pages are counted
   against the same per-address and per-location attempt limiters as
   connections, except what is answered from configuration (the
   authorization server and Bluesky client metadata, and preflights) and
   those 404s and 405s. Probes
   retain Worker rate limiting and origin checks; live text requests are
   counted against the same per-address and per-location attempt limiters
   as connections. The related origins are answered from configuration
   without the Durable Object, like the Worker's other cheap answers, so
   they spend no attempt; like every request, they count toward the flood
   trip.
   Header comparison is case insensitive. Have Cloudflare validate
   the expression before saving. Place it before any applicable Skip rule.
   With live text, also add `apron_write_streaming` as a Configuration Rule
   (phase `http_config_settings`) that sets Request Body Buffering to None
   for `PUT` on `/w/`. On the default, Standard, the edge may hold a
   writer's first bytes until more arrive, so typed keys or a slow
   command's output reach readers late. The bodies it streams are opaque
   to the WAF anyway; the Worker checks each write's signed token before it
   reads the body, and live text's limits bound what a writer can send.
   Add `apron_browser_redirect` as a Single Redirect (phase
   `http_request_dynamic_redirect`), which runs before the custom rules: a
   browser opening the server's address as a page (a `GET /` that is neither
   a WebSocket handshake nor a status probe, which `apron_invalid_request`
   would block) is sent with a 302 to `CLIENT_URL` as production sets it
   (`https://link.apron.chat/` by default, where the visitor picks an Apron
   app; apron.chat's production sets `https://web.apron.chat/`), with `#server=wss://<the request's host>/` prefilled, a Preview's
   included. The target is built from `http.host`, so it names no server;
   the redirect never invokes the Worker. The Worker sends the same
   redirect itself, to `GET` and `HEAD`, where no edge rule stands in front
   of it (`wrangler dev`, or a deployment without these rules); with
   `CLIENT_URL` empty, the file has no redirect rule, and
   `apron_invalid_request` blocks the page load, as the Worker answers it
   with a 404. When production's `CLIENT_URL` changes, update the rule's
   target from the regenerated file.
3. Optionally create `apron_admission_off`, disabled, as an emergency Block rule.
   Enabling it prevents new requests from invoking the Worker, on the
   Preview hosts too. It does not close
   already upgraded sockets. Never replace unrelated rules with this file.
   On Workers Paid, also create:
   - `apron_budget_stop`, disabled, which blocks the server hostname, the
     Preview hosts, and, with uploads, the media hostname. The
     [budget guard](configuration.md#budget-guard) turns it on and off; do not
     change it by hand or reuse it for anything else.
   - With uploads, `apron_media_invalid`, enabled, which lets the media
     hostname serve only `GET` and `HEAD` of keys under `/f/`, `/a/` and `/e/`,
     without a query string that would skip the cache.
   - With uploads, `apron_media_nosniff`, enabled, as a Response Header
     Transform Rule (phase `http_response_headers_transform`), which sets
     `X-Content-Type-Options: nosniff` on everything the media hostname
     serves, so that no page can run an uploaded text as a script.
     `MEDIA_NOSNIFF` tells the server it is on; text attachments are taken
     only then.

   Place these before any applicable Skip rule.
4. The optional rate rule `apron_connection_attempts` is **disabled by design**.
   It counts per location and source IP over 10 seconds. Free WAF rate rules
   cannot filter by hostname: it would count `/` and `/ws` on `apron.chat`,
   `web.apron.chat`, and every other hostname in the zone. Enable it only after
   explicitly accepting that impact and checking the available single rate-rule
   slot. Leave it disabled otherwise; the Worker admission limiter still applies.
5. Deploy the Worker by merging to `main` (the Deploy workflow runs
   `npm run deploy` after typecheck and tests) or with `npm run deploy`. Both
   check generated-policy freshness and select `wrangler.production.toml`.
   These commands do not install WAF rules. A budget change affecting an enabled
   edge rate rule requires updating that rule from the regenerated definition.

Neither generation nor local tests inspect or mutate the live account. Changes
to rules require the normal dashboard or Rulesets API deployment process. Do not
enable blanket browser challenges on WebSocket handshakes: clients cannot complete
an interactive challenge there. Custom frontends on any origin remain supported,
for guests and signed-in users.

## Verification

After applying rules, use a handful of requests, not a quota-exhaustion load test:

- Confirm a normal handshake on both `/` and `/ws` succeeds, including a custom
  browser origin and an originless client. The app's normal connection caps apply.
- Confirm a plain HTTP `GET /` on the server hostname redirects to
  `<CLIENT_URL>#server=wss://<hostname>/`, and that POST, other paths, and
  `GET /ws` without an upgrade are blocked at the edge; check the matching
  rule in Security Events.
- Confirm `GET /ws?apron_connection_status=1` reaches the Worker and exposes
  capacity errors, `Retry-After`, and the `Apron-Connection-Status: 1` marker to
  the frontend through CORS.
- Where `AUTH_PASSKEY_RP_ID` is the server hostname, confirm
  `GET /.well-known/webauthn` returns `AUTH_PASSKEY_RP_ORIGINS` as `{"origins": [...]}`
  (a 404 where that is empty).
- With the passkey page, confirm `GET /passkey?action=login` without the
  OAuth parameters reaches the Worker and shows "This sign-in link doesn't
  work" (400), with `X-Frame-Options: DENY`.
- With uploads, confirm an uploaded image loads from the media hostname, and
  a query string or a path outside `/f/`, `/a/` and `/e/` there is blocked.
- With `AUTH_EXTERNAL`, confirm `GET /oauth/authorize` reaches the Worker
  (its sign-in page, or "This sign-in link doesn't work" without the OAuth
  parameters), and an unknown path such as `GET /oauth/x` gets the Worker's
  404, not the edge's block page. With `AUTH_BLUESKY`, confirm
  `GET /oauth-client-metadata.json` returns the client metadata.
- With Previews, confirm a handshake to `wss://<preview>.previews.apron.chat/`
  succeeds, the same `/oauth/` paths reach the Worker there, and a `POST /`
  and a `PUT /w/x` there are blocked.
- Confirm the web and documentation hosts are unaffected by the custom rules.
- Review aggregate Worker/DO metrics and active edge definitions against the
  generated policy. Local tests verify admission behavior, not live WAF billing.

## When capacity runs low

On Workers Paid, the budget guard turns on `apron_budget_stop` by itself as
usage nears the plan's allowances. To stop new Worker invocations by hand,
enable the hostname-scoped `apron_admission_off`.
If only DO admission must stop, set `ADMISSION=false` and deploy: the entry
Worker rejects before invoking the DO, but those HTTP requests still consume
Worker quota. Existing sockets continue; their messages still consume DO request
units even when application handlers reject them. Application frame limits close
abusive sockets but cannot undo already received messages.

Preserve the DO and its data. Do not delete namespaces, rotate object names, or
upgrade billing to recover. Check account-wide usage, including other workloads,
and wait for the documented 00:00 UTC daily reset when a Free quota is exhausted.
Restore admission only after investigating the traffic and remaining capacity.

Rate limits at the edge and in the Worker are approximate, with enforcement
delays and location-local counters. Neither implements an exact global request
budget. Avoid a separate quota DO: each check would itself spend a DO request.

## References

- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [DO pricing and Free exhaustion](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Worker rate-limiter locality and accuracy](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [WAF Free fields, windows, and limitations](https://developers.cloudflare.com/waf/rate-limiting-rules/)
- [Rules language array functions](https://developers.cloudflare.com/ruleset-engine/rules-language/values/)

Record the actual zone plan and installed rule references alongside the
Worker version in the [deployment checklist](guide.md#deployment-checklist),
so later budget changes and drift investigations need not rediscover the
account's capabilities.
