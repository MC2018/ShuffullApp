# Shuffull API contract fixtures

What the Shuffull API puts on the wire, copied verbatim from `MC2018/Shuffull` →
`Shuffull.Core.Tests/Contracts/Golden/` (written there by `ApiContractGoldenFilesTest`). Don't edit them here:
regenerate in Shuffull, then run the hub's `scripts/sync-contract-fixtures.sh`.

`tests/apiContract.test.ts` parses them through the app's zod schemas, and checks the request bodies `ApiClient`
sends against the ones the API binds (the `*-request` files, `user-songs-*` writes, `songs-update`). The funnel-only
files (pending tags and their hold report, YouTube ratings, replacements, the library listing, the tag write-back, song
imports and lyrics) come along because the hub script copies the whole set to every consumer. `listens.json` and
`listens-request.json` are the listen log's outcomes and the body the app sends (ShuffullApp#57). `listens-stats.json`
is the per-song stats behind song details and the "Maybe drop this" list (ShuffullApp#115), and `recap.json` the
yearly recap the December recap screen reads (ShuffullApp#116). `songs-deleted.json` is the page the Deleted
songs screen reads (ShuffullApp#59). `devices-checkin.json` and `devices-checkin-request.json` are the device
check-in's response and the body the app sends; `listens-request.json` carries the same device id (ShuffullApp#58).
`song-merges.json`, `songs-merge.json` and `songs-merge-request.json` are the song-merge feed and the curator's merge
(MC2018/Shuffull#142). Nothing parses them yet: ShuffullApp#220 applies the feed and ShuffullApp#221 adds the merge.
`songs-sizes.json` is the per-song download size list for the auto-download settings (MC2018/Shuffull#150).
Nothing parses it yet: ShuffullApp#226 adds the client and schema, and should add a golden test for it then.
