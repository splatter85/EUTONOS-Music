# S22 performance controls

Beat sync, quantize and nudge, hot cues, beat jump, slip loops and a beat-synced effect rack sharing one transport and tempo map with Auto. The implementation plan is `local/s22-plan.md` (owner-local, not published); this file records what has landed. Listening, a real phone and physical output are NOT TESTED.

## Hot cue store (S22 increment 2a)

Data only: no UI, no player change, no audio. It is the store that later increments (cue set/trigger, engine reads) will use.

**Schema `em.hot-cues.v1`** (`web/hot-cues.ts`, strict; unknown keys refused everywhere). Songs are keyed by the audio SHA-256 only (64 lowercase hex), with no analysis version in the key, so cues survive an analysis version bump. A song holds up to 8 slots `{slot 0-7, frame, snap beat|bar|none, gridSource measured|requested, updatedAt}`, a `gridOffsetFrames` nudge and its own `updatedAt`. `frame` is an integer count of frames at the audio file's own sample rate (0 to 2^32-1). `gridOffsetFrames` is bounded to +-9600 frames in the schema (50 ms at 192 kHz); `gridOffsetLimitFrames(sampleRate)` gives the exact +-50 ms bound for a file's rate (2205 at 44.1 kHz, 2400 at 48 kHz) for callers to apply. Caps: 512 songs and 256 KiB of serialized songs.

**Merge.** Per song, the strictly newest `updatedAt` replaces the other copy whole; a tie keeps the existing copy. Deleting a cue is a newer song record without it. The same rule runs in the PC file and in the browser store, so an older pending browser edit never overwrites a newer PC record: it is dropped, and the PC copy adopted. The offline queue pushes only songs whose local copy is newer than the PC copy, and only those songs.

**Persistence.** Browser `localStorage` (`eutonos-music.hot-cues.v1`, with the pending song list) plus `local/hot-cues/cues.json` through the relay (`scripts/hot-cue-file.ts`; git-ignored, atomic tmp + rename, symlink and junction refusal, size cap, a write that changes nothing is not counted in `rev`). IndexedDB is not used: the 256 KiB cap fits localStorage.

**Relay.** `/api/dj/cues` GET and POST, added to the existing DJ route allowlist only (relay token and DJ origin guard unchanged; no phone-side route). POST body `{songs}` (optionally with `version`); 400 `invalid-cues` for a bad body, 413 for a body or store over the cap (`LIMITS.cuesBytes`), 409 for an unsafe path.

**Checks.** `tests/hot-cues.test.ts` (schema, caps, merge, file, relay, store, the older-pending-vs-newer-PC regression, reload restore from the PC file). No browser check in this increment.
