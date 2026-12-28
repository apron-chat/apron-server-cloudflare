- Keep the storage cost profile (`docs/cost-profile.json`, checked by `test/cost-profile.integration.test.ts`) current, and justify in the pull request any change that raises a cost before regenerating it with `npm run cost:profile`.

## Error messages

Write an error `message` that clients show along the style guide in shazow/apron's AGENTS.md: prose, an explicit subject, plain terms, and the protocol's current names (`triggers`, not version 10's `wake`).

- Start it with what it is about, so a reader can tell at a glance: no leading "A", "An" or "The". "Record is not a JSON object"; a general rule reads in the plural, "Bots can't be admins".
- Start it with a capital letter: "Unknown room", "New message needs a body".
- Don't end it with a period, even when it holds two sentences: "Thread limit reached. Old threads are removed when all members have left". Clients add their own words after it, such as "Try again in …".
- When it starts with a name that a frame carries (a field, method or value, such as `room_id`, `body.format` or a user ID), keep that name exactly as it is on the wire, lowercase included: "room_id must be a non-empty string".
- A `retry_after` message does not say when to retry: clients add that from `data.retry_after`.
- A code that a program reads, such as `thread_limit`, goes in `data.reason`, not in `message`.

## Correct by construction

Prefer code where the wrong version does not compile or cannot run to code that is right only when every caller remembers.

- Act only if still current: an async completion, a deferred cleanup or a refusal acts only if the instance it started with is still the current one. Carry its token, connection or generation, and compare it at the write: a late refusal of an old token does not end the mirror a new token runs.
- Re-check after `await`: in a Durable Object, other events run at any `await` between a read and a write, so what was read may be stale by the write. Re-check it at the write, or do both in one transaction or one synchronous block: a rejoin that reads the members, awaits the owner's listings and then joins them rejoins no one who left meanwhile.
- Normalized values are branded types with one constructor, and whatever stores, compares or sends them takes the brand, so a value that skipped normalization does not compile: `CleanName` is made only by `cleanName`, and compared with `sameName`.
- One key constructor per kind of key (storage and limiter keys, request and dedup IDs), taking every field: `userPrincipal(userId)`, not `` `user:${userId}` `` written again, so that the write, the read and the cleanup build the same key.
- Allowlists for anything a remote party can send: keep the fields and values known to be safe and drop the rest, rather than removing those known to be unsafe.
- Tests assert the end state (what is stored, or what a client was finally sent), not the order events arrived in, which other events may change.
