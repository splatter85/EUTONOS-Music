# S22 performance controls

Beat sync, quantize and nudge, hot cues, beat jump, slip loops and a beat-synced effect rack sharing one transport and tempo map with Auto. The implementation plan is `local/s22-plan.md` (owner-local, not published); this file records what has landed. Listening, a real phone and physical output are NOT TESTED.

## Inc 1: transport, quantize, beat jump, grid nudge

**What.** One transport map per playing set deck (`web/transport-map.ts`), anchored at the single audio clock and the deck's native playhead. Grid order: the settled merged analysis, then a measured dossier grid (confident tempo and downbeats only), then the requested pack grid; every readout labels which one is used ("requested grid (not measured)" when nothing is measured). Studio's set page gets a **Performance: beat jump and grid** row per deck (`web/perform-controls.ts`): jump size 1/2/4/8/16/32 beats, quantize next beat / next bar / off (100 ms ahead), Jump back / Jump forward / Cancel jump, Grid -5 ms / +5 ms, and requested / prepared / audible readouts.

- **Beat jump.** A manual `perform` control request (`src/control.ts`, manual only; automation is rejected). The jump fires on the next grid line at least 100 ms ahead, moves by whole beats on the grid in use (beat phase kept within one frame) and is a transactional 10 ms equal-power splice in `RecordedSource.scheduleSegment`: a new buffer source on the same native buffer starts at the target while the playing one stops after the splice. Any failing native call rolls everything back and the song keeps playing unchanged. A prepared jump can be cancelled until one render quantum before it fires. Targets must stay at least one bar before the end.
- **Arbitration with the DJ.** While a Next is preparing, the preparation is invalidated and the same Next re-selected from the new playhead. While a handover is scheduled but not audible, it is cancelled, the jump applied and the same armed Next re-planned once (same command, Auto's handled song stays handled, so no extra Auto step). Once a handover prelude or mix is audible, jumps are refused on both decks (the nudge is still allowed). A refused jump changes nothing. A background pair search planned from the old playhead is cancelled.
- **Grid nudge.** +-5 ms steps up to +-50 ms per song, kept in the song file's own frames and saved through the hot cue store (`gridOffsetFrames`; PC file when the relay is connected, otherwise this browser). The nudge never moves audio; only later quantized actions use it.
- **Readiness.** A jump needs a playing deck on native PCM at unity: no entry automation, speed ramp or processed (time-stretched) audio left, no exit scheduled, no splice running. The readout says which condition blocks it.

**Limits.** Phone commands are not added (phone allowlist unchanged). Jumps are refused while a deck still plays a processed or rate-ramped entry, so a just-mixed deck becomes jumpable only once it reaches native PCM. When nothing is measured the requested grid is used and labelled. The mix precheck's "from playback" view is computed from the latest playhead anchor only. Each splice is equal-power; on correlated material (a beat on top of the same beat) it can be up to +3 dB for 10 ms. Every new junction has at most two inputs. WSOLA limits, the true-peak ceiling, pair search (off by default) and relay auth are unchanged.

**Evidence (Windows 11, Node 26, Chromium 151).**

- `tests/transport-map.test.ts` (7 tests): grid order and labels, dossier grid gating, exact clock/native inverses, beat phase within one frame for every jump size on requested, measured and nudged grids, quantum placement, target range, strict `perform` request shape and manual-only acceptance.
- `tests/perform.test.ts` (7 tests, Web Audio double): splice calls and equal-power ramps, deck position after a jump, `start()` fault injection rollback, refusals, nudge limit, prepared/cancel through the DJ, Auto scheduled-then-jump re-planning once with the same command, audible refusal on both decks, jump while preparing.
- `scripts/perform-browser-check.ts` (Chromium, OfflineAudioContext with suspend/resume on the audio clock; part of `check:browser`): an untouched source and a cancelled jump both render bit-identically to a plain buffer source; +8 (beat), -16 (bar) and +4 (unquantized) jumps on a 123 BPM click track render bit-identically twice; all 18 onsets after the splices land within 1 frame (0.021 ms) of the beat grid (limit 1 ms); outside the splices the output equals the native recording from the target exactly; a 440 Hz sine splice's largest sample step was 0.0285 against the sine's own 0.0288 (bound 2x); a second jump is refused mid-splice. 10 of 10 consecutive runs exited 0.

**NOT TESTED:** listening, physical output, a live (non-offline) AudioContext under load, the Studio buttons driven in a browser, phone control, Safari, Firefox, macOS and Linux.

## Hot cue store (S22 increment 2a)

Data only: no UI, no player change, no audio. It is the store that later increments (cue set/trigger, engine reads) will use.

**Schema `em.hot-cues.v1`** (`web/hot-cues.ts`, strict; unknown keys refused everywhere). Songs are keyed by the audio SHA-256 only (64 lowercase hex), with no analysis version in the key, so cues survive an analysis version bump. A song holds up to 8 slots `{slot 0-7, frame, snap beat|bar|none, gridSource measured|requested, updatedAt}`, a `gridOffsetFrames` nudge and its own `updatedAt`. `frame` is an integer count of frames at the audio file's own sample rate (0 to 2^32-1). `gridOffsetFrames` is bounded to +-9600 frames in the schema (50 ms at 192 kHz); `gridOffsetLimitFrames(sampleRate)` gives the exact +-50 ms bound for a file's rate (2205 at 44.1 kHz, 2400 at 48 kHz) for callers to apply. Caps: 512 songs and 256 KiB of serialized songs.

**Merge.** Per song, the strictly newest `updatedAt` replaces the other copy whole; a tie keeps the existing copy. Deleting a cue is a newer song record without it. The same rule runs in the PC file and in the browser store, so an older pending browser edit never overwrites a newer PC record: it is dropped, and the PC copy adopted. The offline queue pushes only songs whose local copy is newer than the PC copy, and only those songs.

**Persistence.** Browser `localStorage` (`eutonos-music.hot-cues.v1`, with the pending song list) plus `local/hot-cues/cues.json` through the relay (`scripts/hot-cue-file.ts`; git-ignored, atomic tmp + rename, symlink and junction refusal, size cap, a write that changes nothing is not counted in `rev`). IndexedDB is not used: the 256 KiB cap fits localStorage.

**Relay.** `/api/dj/cues` GET and POST, added to the existing DJ route allowlist only (relay token and DJ origin guard unchanged; no phone-side route). POST body `{songs}` (optionally with `version`); 400 `invalid-cues` for a bad body, 413 for a body or store over the cap (`LIMITS.cuesBytes`), 409 for an unsafe path.

**Checks.** `tests/hot-cues.test.ts` (schema, caps, merge, file, relay, store, the older-pending-vs-newer-PC regression, reload restore from the PC file). No browser check in this increment.

## Effect rack and limiter (S22 increment 3a)

**Status:** built in isolation on `work/emf-s22-inc3a-fx`. It is **not wired** into `src/player.ts` or `web/studio.ts`. Increment 3b inserts preMaster → limiter → output into the player graph.

**Source:** `web/true-peak-limiter.ts` (the DSP core, which imports nothing), `web/true-peak-worklet.ts` (the AudioWorkletProcessor), `web/fx-sources.ts` (seeded generators), `web/fx-rack.ts` (`FxRack`). Two small export-only edits support them. `Lane` and a read-only `postLifetimeTap()` are now exported from `web/deck-mixer.ts`. `TRUE_PEAK_PHASES` is now exported from `src/audio-analysis.ts`. Neither change alters behaviour.

### Graph

source taps → per-source send lanes → echo bus (Delay ≤ 2 s, low-passed feedback loop) and reverb bus (Convolver with a generated impulse response) plus one-shots (noise riser, impact) → rack sum → trim -3 dB → preMaster (summed with the dry decks at `rack.input`) → true-peak limiter (AudioWorklet) → `rack.output`. Volume, mute and the stream tap stay downstream of `rack.output`.

**Summing order and determinism.** Chromium adds the connections arriving at one node input in an order it does not specify, and that order can change from one context to the next. Floating-point addition is not associative. When three or more inputs at one junction were non-zero at once, two identical renders differed by 1-2 float32 LSBs (up to 2.4e-7). That made the first bit-identical check flaky.

Every rack junction is therefore a binary tree: no node input receives more than two connections, and a + b is exactly commutative.
- The per-source sends feed fixed per-slot leaves.
- The wet returns join as (echo + reverb) + (riser + impact).
- The delay input sums exactly two connections: the send tree and the feedback loop.

With that tree, Chromium OfflineAudioContext renders of the rack are bit-identical across contexts.

The same caveat applies to increment 3b. preMaster has one rack connection (the trim), but if two decks and the rack all connect to it directly, they will sum in an unspecified order. Bit-identity of the full mix then holds only if 3b keeps the binary structure, for example by pairing the decks first. Real-time contexts are not claimed bit-identical.

### Limiter

- **Detection:** the BS.1770-5 Annex 2 4x polyphase FIR plus the sample peak. The core keeps its own copy of the phases so the worklet module needs no imports. A Node test asserts that copy is identical to the exported `TRUE_PEAK_PHASES`.
- **Gain:** one gain linked across all channels. A sliding minimum spans the lookahead, a box-filtered attack reaches the required gain before the over arrives, and the release is a one-pole of 80 ms. The ceiling is -1 dBTP. There is **no makeup gain**: below the ceiling the gain is exactly 1. `DynamicsCompressorNode` is not used.
- **Latency:** `max(12, round(1.5 ms × rate))`. That is 72 frames (1.500 ms) at 48 kHz and 66 at 44.1 kHz. Chromium measured 72 frames in a real worklet render.
- Non-finite input samples become silence and never corrupt the limiter's internal state. Output is deterministic and does not depend on block size.
- **Loading:** `audioWorklet.addModule(new URL('./true-peak-worklet.js', import.meta.url))`, the same module-relative pattern as `web/mix-precheck.ts`. The unchanged `scripts/serve.ts` already serves `/dist/web/<name>.js`, so the worklet and its core module are servable as `text/javascript` with no server change.
- **Failure:** if `addModule` rejects or AudioWorklet is missing, the rack is disabled and `input` connects straight to `output`, so the dry path is unchanged. A processor error after loading (an `error` message or `processorerror`) disables the rack at runtime and routes around the limiter. In that case the failed processor passes the dry signal through rather than going silent.

### Rack caps (enforced; refusals are returned as values, never thrown)

| Effect | Caps |
| --- | --- |
| Echo throw | Delay = beat fraction × 60/BPM (128 frames to 2 s); feedback ≤ 0.45; wet ≤ 0.5; send open 1-8 whole beats; tail = time to fall 80 dB, capped at 8 s, after which the wet return is forced shut |
| Reverb throw | Seeded generated impulse response ≤ 4 s (default 2.5 s); wet ≤ 0.5; send open 1-8 beats |
| Noise riser | 2, 4 or 8 bars, ending on the given downbeat; peak ≤ -12 dBTP (before the rack trim); at most one per 8 bars |
| Impact | ≤ 2 s; peak ≤ -9 dBTP (before the rack trim) |
| Rack | trim -3 dB; at most 4 sources; every action at least 100 ms ahead on the audio clock (no timers) |

**Refusal reasons:** `rack-disabled`, `fx-off`, `manual-owned`, `busy`, `invalid`, `too-soon`, `over-cap`, `rate-cap`, `unknown-source`, `native-failure`. If a native scheduling call fails, the rack rolls back what it had already scheduled and stays usable.

**No hard cuts:** sends open and close with 5 ms ramps, wet returns fade over 50 ms, and every generated buffer ends on a raised-cosine fade.

**FX off:** every send and wet lane is taken to 0 through the S20 `Lane` 20 ms slew, so all are silent within 50 ms. Pending one-shots stop, prepared automation is discarded (FX on does not resume it) and new actions are refused until FX on.

**Ownership:** this uses the S20 lane semantics. Slots belong to `dj` by default. A manual (`you`) one-shot leases its slot until its end frame (automatic return) or an explicit `handBack`. A `dj` request on a leased slot is refused as `manual-owned`. A bus stays busy until its tail ends.

### Generators

`web/fx-sources.ts` uses mulberry32 noise. It has no audio asset files.

- **Riser:** high-pass/band-pass blend whose cutoff sweeps upward exponentially, with a rising envelope.
- **Impact:** a pitch-dropping sine boom plus a low-passed noise transient, with a 2 ms attack.
- **Reverb impulse response:** decorrelated stereo exponential decay with progressive damping.

The same seed and parameters reproduce identical bytes in the same JavaScript engine. Byte identity across different engines is not claimed, because `Math.tan` and `Math.exp` are engine-provided. Peaks are normalised with the limiter's true-peak estimate.

### Evidence (Windows 11, Node 26, Chromium 151)

- `tests/fx-rack.test.ts` (Node, 19 tests):
  - Limiter: hostile inputs (full-scale and Nyquist squares, fs/4 inter-sample overs, a ±1 pattern, +6 dB noise, bursts, gated overs, a one-sided over, 44.1 kHz) measure ≤ -1 dBTP + 0.05 on the independent `analyzeAudio` meter. Below the ceiling, output equals input delayed within 1e-6 with a minimum gain of exactly 1. Output is deterministic and independent of block size.
  - No rack junction receives more than two connections (regression test for the summing-order flake).
  - Worklet processor: the ready path, plus core-failure reporting and dry passthrough.
  - Generators: byte reproducibility and caps.
  - Rack (on a scheduling double): echo delay within ±1 frame, send closed at N beats, tail ≤ 8 s, FX off within 50 ms with a ramp, caps, leases, native-failure rollback, worklet load failure and runtime failure leaving the rack disabled with the dry path intact.
- `scripts/fx-browser-check.ts` (Chromium, real worklet, OfflineAudioContext; part of `check:browser`):
  - The worklet modules are servable.
  - Latency measured 72 frames, and the identity error below the ceiling is 0.
  - Hot fixtures (+3.5 dBFS squares and inter-sample overs) with echo, reverb, riser and impact all firing measured -1.000 dBTP at the master, and three renders in separate contexts were bit-identical. After the summing-tree fix the check passed 20 of 20 consecutive runs; before it, 2 of 6.
  - Echo measured 16875 frames against 16875 expected.
  - A 2-beat throw closed at 2 beats, and the 8 s tail was forced shut.
  - FX off was silent within 50 ms plus latency, and ramped rather than cut.
  - Riser measured -15.00 dBTP and impact -12.00 dBTP at the rack output.
  - A missing worklet module left the rack disabled with the dry path bit-identical.

**NOT TESTED:**

- Listening, physical output, real-time (non-offline) CPU headroom of the worklet.
- Safari, Firefox, macOS and Linux worklet behaviour.
- Player and Studio integration (increment 3b).
