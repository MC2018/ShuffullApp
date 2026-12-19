# Shuffull API contract fixtures

What the Shuffull API puts on the wire, copied verbatim from `MC2018/Shuffull` →
`Shuffull.Core.Tests/Contracts/Golden/` (written there by `ApiContractGoldenFilesTest`). Don't edit them here:
regenerate in Shuffull, then run the hub's `scripts/sync-contract-fixtures.sh`.

`tests/apiContract.test.ts` parses them through the app's zod schemas, and checks the request bodies `ApiClient`
sends against the ones the API binds (the `*-request` files, `user-songs-*` writes, `songs-update`). The funnel-only
files (pending tags and their hold report, YouTube ratings, replacements, the library listing, the tag write-back, song
imports and lyrics, the artist photo queue and its reports) come along because the hub script copies the whole set to every consumer. `listens.json` and
`listens-request.json` are the listen log's outcomes and the body the app sends (ShuffullApp#57). `listens-stats.json`
is the per-song stats behind song details and the "Maybe drop this" list (ShuffullApp#115), and `recap.json` the
yearly recap the December recap screen reads (ShuffullApp#116). `songs-deleted.json` is the page the Deleted
songs screen reads (ShuffullApp#59). `devices-checkin.json` and `devices-checkin-request.json` are the device
check-in's response and the body the app sends; `listens-request.json` carries the same device id (ShuffullApp#58).
`song-merges.json`, `songs-merge.json` and `songs-merge-request.json` are the song-merge feed and the curator's merge
(MC2018/Shuffull#142). Nothing parses them yet: ShuffullApp#220 applies the feed and ShuffullApp#221 adds the merge.
`songs-sizes.json` is the per-song download size list the Auto-download screen and the free-space floor read
(MC2018/Shuffull#150, ShuffullApp#226).
`artists-changed.json` is the artist sync feed that carries each artist's photo (MC2018/Shuffull#164). Nothing parses
it yet: ShuffullApp#252 reads it. The `play-queue-*` files are the Alexa skill's play queue (MC2018/Shuffull#157,
MC2018/Shuffull#162) and come along with the rest.
