- Keep the storage cost profile (`docs/cost-profile.json`, checked by `test/cost-profile.integration.test.ts`) current, and justify in the pull request any change that raises a cost before regenerating it with `npm run cost:profile`.

## Error messages

Write an error `message` that clients show along the style guide in shazow/apron's AGENTS.md: prose, an explicit subject, plain terms, and the protocol's current names (`triggers`, not version 10's `wake`, except where it repeats a field the client sent).

- Start it with what it is about, so a reader can tell at a glance: no leading "A", "An" or "The". "Record is not a JSON object"; a general rule reads in the plural, "Bots can't be admins".
- Start it with a capital letter: "Unknown room", "New message needs a body".
- Don't end it with a period, even when it holds two sentences: "Thread limit reached. Old threads are removed when all members have left". Clients add their own words after it, such as "Try again in …".
- When it starts with a name that a frame carries (a field, method or value, such as `room_id`, `body.format` or a user ID), keep that name exactly as it is on the wire, lowercase included: "room_id must be a non-empty string".
- A `retry_after` message does not say when to retry: clients add that from `data.retry_after`.
- A code that a program reads, such as `thread_limit`, goes in `data.reason`, not in `message`.
