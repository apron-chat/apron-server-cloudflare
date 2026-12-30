# Archives of other servers

`aprond.jsonl` is an ARCHIVE.md v1 file that apron-server-go's `aprond
export` wrote (`aprond.ExportArchive`): its
`aprond/testdata/archive/aprond.jsonl`, of the history its
`TestArchiveFixture` makes. It has three rooms, `general`, a thread of it and
a private room, and messages with an edit, reactions, a reply, a deletion and a
move into the thread, by two guests, one of whom left.
`store-restore.integration.test.ts` imports it through the Store. To refresh
it, run `go test ./aprond -run TestArchiveFixture -update-archive` in
apron-server-go and copy the file here.
