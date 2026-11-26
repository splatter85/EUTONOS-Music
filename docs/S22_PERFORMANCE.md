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

## Inc 2b: hot cues, slip loops, beat roll, live nudge

**What.** Increment 2b adds new manual `perform` actions to `src/control.ts`: `cue-set`, `cue-trigger`, `cue-clear`, `loop`, `roll`, `release`, `live-nudge` and `live-nudge-reset`. Each has a strict shape, and automation is rejected. They use increment 1's transport map, readiness checks and DJ arbitration. All of it is built and checked; none of it has been listened to.

The DJ arbitration works in three phases:
- **A Next is preparing:** the preparation is invalidated and re-selected.
- **A handover is scheduled but not yet audible:** it is cancelled and the same armed Next is re-planned once.
- **A handover is audible:** cue triggers, loops, rolls, release and live nudges are refused on both decks.

Cue set and cue clear never move audio, so they bypass arbitration, like the grid nudge.

Studio's performance card adds per deck:
- cue pads 1-8, with a pad mode select (play, set if empty / set at playhead / clear) and a snap select;
- Loop ½/1/2/4 and Roll 1/2, 1/4, 1/8 buttons that show their active state, plus Release;
- Nudge −5 ms / +5 ms / reset;
- a loop readout giving the audible position, the shadow position and the time to exit.

All of this lives in `web/perform-controls.ts`. Phone commands, the phone allowlist and `scripts/phone-relay.ts` are unchanged.

### Hot cues

- **Cue set** stores the playhead's native frame, snapped to the **nearest** beat or bar line (or not snapped), through the existing hot cue store. It is kept at the file's own rate, with the grid source labelled measured or requested. The player is handed the store with `setHotCueStore()`; there is no second store. With no store, hot cues are refused.
- **Cue trigger** is a quantized move: the cue point starts on the next beat or bar line (or 100 ms ahead when quantize is off), through the same transactional 10 ms equal-power splice as a jump. It can be cancelled until it fires. A cue less than one bar before the end is refused.
- A beat-snapped cue triggered on a beat lands in phase within 1 frame. An unsnapped cue plays from its exact point.

### Slip loops and beat rolls

- **The passage.** The loop audio is rendered ahead into one passage (`web/loop-render.ts`). Repetition j starts at `round(j * period)`, so a fractional period never drifts. The period comes from the grid at the loop start. Each repetition is the native recording sample for sample, except for a baked 5 ms equal-power seam at its end, so the wrap is never a hard cut.
- **Engage.** The loop engages on the quantized line (a roll on its next 1/2, 1/4 or 1/8-beat line). The engage is an **equal-gain** 10 ms crossfade between the playing node and the passage, which start with identical samples, so the level stays at unity.
- **Exit.** An equal-power 10 ms splice into the native recording at the **shadow** position, `start + exit - engage`: where the song would have been had it never looped. The auto-exit is scheduled together with the engage, on the audio clock.
- **Release** brings the exit forward to the next line of the shadow grid (a roll: its next subdivision line; a loop: its quantize unit). The new exit is fully scheduled before the old one is withdrawn, and any failed native call rolls back to the original exit.
- **Cancel.** A loop that has not yet engaged can be cancelled; the old node then plays to its own end again. Cancel on an engaged loop means release.
- **Junctions.** (passage + exit) → loop mix and (old path + loop mix) → source gain, so each junction has two inputs.

### Live nudge

- Each step bends the playing node's speed for a whole number of render quanta, starting on a 128-frame boundary. The bend is 2^k × 128 frames, at most 2% off speed (an exact float32 rate), so the deck ends up exactly ±5 ms further along. It is never a splice.
- The total is bounded to ±50 ms, held in memory per deck and song, **never saved**, and cleared when the song leaves the deck.
- Reset bends back by the whole offset (up to 2.7 s at 48 kHz for 50 ms).
- A live nudge cannot be withdrawn once scheduled; nudge the other way instead.

### Caps

- A slip loop auto-exits after **8 bars** (32 beats), and after at most 32 s; a beat roll after **1 bar**.
- Both caps shrink near the end of the song, so that one bar always follows the exit. A loop that cannot fit is refused.
- Live nudge: 5 ms steps, ±50 ms in total, bend at most 2%.

### Snapshot and planner

- `snapshot().performance` keeps requested, prepared and audible distinct. A loop or roll is prepared until it engages, then appears as `audible[].loop` (audible native frame, shadow, exit, released) until its exit splice ends, and then becomes `lastMove`.
- `audible[].liveNudgeMs` shows the live offset. The transport map follows the shadow during a loop.
- A handover is planned no earlier than 2 s after a loop's exit splice, and handover exits wait for every move (splice, loop, bend) to finish.

### Limits

- While a loop, roll or bend is running on a deck, that deck takes no other playhead move. A cue trigger is refused, not converted into a loop exit, so release first.
- Cue set during a loop marks the shadow position, not the audible one.
- During a bend the pitch is briefly up to 2% off (about 0.35 semitone).
- The passage is rendered on the main thread when the loop is requested: at most 32 s of audio.
- On a measured grid whose bars vary in length, the loop period is the local beat length at the loop start.
- WSOLA 0.85-1.15, the true-peak ceiling and pair search (off by default) are unchanged.

### Evidence (Windows 11, Node 26, Chromium 151)

- **`tests/perform-2b.test.ts`** (11 tests, Web Audio double):
  - cue snap modes and store round trip through a reload;
  - cue trigger splice and phase within 1 frame;
  - slip loop passage samples, equal-gain engage, two-input junctions, shadow exit equal to the unlooped position, release on the next beat line;
  - the 8-bar auto-exit, and cancel before engage;
  - roll subdivision timing, its 1-bar cap and release;
  - live nudge dyadic bend, ±50 ms bound and reset;
  - `start()` fault rollback for loop, roll and cue;
  - refusal on both decks during an audible handover (cue set still allowed);
  - a loop while a handover is scheduled re-plans the handover after the loop exit;
  - strict control parsing and automation rejection;
  - the loop renderer.
- **`scripts/perform-2b-browser-check.ts`** (Chromium, OfflineAudioContext with suspend/resume; appended to `check:browser`), on a 123 BPM click track:
  - **Cue trigger:** onsets within 1 frame of the grid; output after the splice equals the native recording from the cue exactly.
  - **Slip loops:** a 2-beat loop released after about 5 beats, and a 1-beat loop that auto-exits at its cap. Both exits land exactly on the unlooped position. Onsets inside and after the loops are within 1 frame (0.021 ms) of the grid. Repetitions and post-exit output equal the native samples (max diff 3e-12). The equal-gain engage differs from native by at most 7.5e-8. Repeat renders are bit-identical.
  - **Roll 1/4:** onsets within 0 frames of the quarter-beat grid, released on a quarter-beat line, and the song resumes on its grid exactly.
  - **Continuity on a 440 Hz sine:** across the engage, seams and exit, the largest sample step was 0.0291, against the sine's own 0.0288 (bound 2x; a hard wrap would be 0.497).
  - **Live nudge:** a 32768-frame bend at rate 1.0146484375, after which the output equals the native recording 10 ms further on, sample exact.
  - The increment 1 and increment 2b browser checks each passed 10 of 10 consecutive runs (exit 0). `npm test` passed 873 of 873.

**NOT TESTED:**
- listening and physical output;
- a live (non-offline) AudioContext under load;
- the Studio pads and buttons driven in a browser;
- phone control (not added);
- Safari, Firefox, macOS and Linux.

## Effect rack and limiter (S22 increment 3a)

**Status:** built in isolation on `work/emf-s22-inc3a-fx`. Increment 3b (below) wires it into the set player and Studio.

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
- Player and Studio integration: see increment 3b below.

## Inc 3b: rack and limiter in the player and Studio

**Source:** `web/player-master.ts` (new, `PlayerMaster`), `src/player.ts`, `src/control.ts`, `src/dj.ts`, `src/web-audio.ts` (`effectSyncProblem`), `src/mix-automation.ts` (binary band split), `web/deck-mixer.ts` (per-deck outputs), `web/perform-controls.ts`, `web/studio.html`, `web/studio.css`. Tests: `tests/rack-3b.test.ts`, `scripts/rack-browser-check.ts` (appended to `check:browser`).

**Scope:** set mode only (the route-free player that Studio and the DJ use). Authored A/B pair players are unchanged and have no limiter or rack.

### Graph

```
deck A lifetime + deck A echo return -> deckOut.a ┐
deck B lifetime + deck B echo return -> deckOut.b ┴-> preMaster ┐
rack wet (echo + reverb) + (riser + impact) -> trim -3 dB ------┴-> rack.input -> limiter -> rack.output
rack.output -> output (volume / mute) -> destination and the S17 stream tap
```

- **Binary summing everywhere.** No node input in the set-player graph receives more than two connections. Each deck has its own output (its lifetime gain plus its own echo return), the two deck outputs join at preMaster, and preMaster plus the rack trim join at the rack input. The S21 three-band split now sums (low + mid) first and then adds high. The Node test walks every node the player creates, with both decks audible and every effect fired, and asserts fan-in ≤ 2.
- **Per-deck sends** tap each deck after its lifetime gain (post-fader), so a throw follows the deck's fader and crossfader.
- **Loading:** `PlayerMaster` starts the dry path (preMaster → output) at once and inserts the rack when the worklet has loaded. The player waits for `ready` before it starts a song, so the switch never happens while music plays. A worklet that has not loaded after 5 s is abandoned and the dry path stays.
- **Failure:** if the worklet fails to load, the rack is disabled, preMaster reaches the output through the rack's bypass with no limiter and no added delay, and every effect is refused as `rack-disabled`. If the processor fails later, the rack bypasses itself at runtime with the same result.

### Limiter latency and how it is handled

The limiter adds a constant `max(12, round(1.5 ms × rate))` frames, which is 72 frames (1.5 ms) at 48 kHz.
- **Shared delay:** every audible path passes through the single limiter: both decks, every effect and the stream tap, which sits downstream of `rack.output`. Everything is delayed by the same amount, so nothing is offset against anything else. The phone stream is not offset from the PC output.
- **Scheduling:** quantized actions are scheduled on the graph clock, as before.
- **Readouts:** they subtract the delay so they show what reaches the output now:
  - the performance audible position (native frame, beat and loop shadow);
  - the `deckSnapshot` position;
  - the classification of an effect as prepared or audible.
- **Unchanged clocks:** deck-move prepared/audible switching and the DJ's transition frames stay on the graph clock. They differ from the heard moment by 1.5 ms.
- **Reporting:** `player.outputLatencyFrames` and `performance.rack.latencyFrames` report the delay. Both are 0 while the rack is loading or bypassed.

### Perform actions (manual only)

These are additive to `{type: 'perform', action}`. Parsing is strict on keys, and automation is rejected (`manual-only`).

| Action | Fields | Timing |
| --- | --- | --- |
| `echo-throw` | `side`; `beats` 1, 2, 4 or 8; `delay` 0.25, 0.5, 0.75 or 1 beat; `quantize` `beat` or `bar` | send opens on the deck's next beat or bar line |
| `reverb-throw` | `side`, `beats`, `quantize` | same |
| `riser` | `side`; `bars` 2, 4 or 8 | ends on a downbeat of that deck's grid |
| `impact` | `side`, `quantize` | next beat or bar line |
| `fx-off` / `fx-on` | none (no `side`) | immediate; silent within 50 ms |

- **Grid:** tempo comes from the deck's own transport map: the local beat length at the fire frame, with the grid nudge included. Every action is at least 100 ms ahead on the audio clock.
- **Seeds:** generator seeds come from the start frame, so the same request at the same frame reproduces the same sound.
- **Refused as `invalid`** when the deck is:
  - not playing or not yet started;
  - in a tempo ramp;
  - playing a processed continuation;
  - in a rate exit.
- **Rack refusals** (`busy`, `rate-cap`, `over-cap`, `too-soon`, `manual-owned`, `fx-off`, `rack-disabled`, `native-failure`) are returned as `reason: detail` and nothing changes.
- **Handover:** effects never move a playhead. Like the grid nudge, they skip handover arbitration and stay available during an audible handover, which they do not disturb.
- **Ownership:** this uses the S20 lane semantics through the rack. A manual action leases its slot (`you`) until the effect ends. DJ requests on a leased slot are refused as `manual-owned`. `SmallPlayer.engineEffect()` is the DJ-owner entry point for increment 4. It is a stub and is not wired to any automation.
- **Stop:** Stop or a new song clears scheduled effects without leaving FX off.

### Snapshot

`snapshot().performance.rack` contains:
- `status` and `limiter` (`loading`, `active` or `disabled`), `disabledReason`, `fxOff`, `ceilingDbtp` (-1) and `latencyFrames`;
- slot `owners` and `busyUntil`;
- `prepared` (not yet heard) and `audible` (heard now) effect lists. The requested action stays in `performance.requested`.

### Studio

The Performance panel has an FX row built in `web/perform-controls.ts`:
- **Settings:** deck to sync to, echo delay, throw length, riser length and FX quantize.
- **Buttons:** Echo throw, Reverb throw, Riser, Impact and an FX off / FX on toggle (`aria-pressed`).
- **Status line:** limiter state, FX off, prepared and audible effects with countdowns, and slots held by you.
- **Refusals:** reasons appear in the existing requested line.

There are no phone commands. The phone allowlist and `scripts/phone-relay.ts` are unchanged.

### Limits

- **Browser check scope:** the check renders the `PlayerMaster` graph, the same class the player builds, with buffer-source decks through the real `DeckMixer` lifetimes. It does not render the full `SmallPlayer`/DJ flow, which an offline context cannot drive.
- **Ceiling measurement:** the ceiling is measured with the 3a tolerance of +0.05 dB. The hot two-deck render read -0.9995 dBTP on the independent `analyzeAudio` meter, against the limiter's own -1 dBTP detector.
- **Possible float drift:** the band split's new summing order may change S21 choreography output by float rounding (ULPs) compared with the previous, unspecified order.
- **Clock offset:** transition frames and deck-move audible switching are on the graph clock and are 1.5 ms ahead of what is heard.

### Evidence (Windows 11, Node 26, Chromium 151)

- **`tests/rack-3b.test.ts`** (11 tests, Web Audio call recorder):
  - strict parsing, automation rejected and the phone files free of rack kinds;
  - whole-graph fan-in ≤ 2 with two decks and every effect;
  - echo throw quantized ≥ 100 ms ahead with the beat-fraction delay;
  - the lease refusing the DJ until the effect ends;
  - busy, rate-cap and invalid refusals;
  - FX off within 50 ms, then FX on;
  - snapshot fields and limiter-delay compensation;
  - worklet load failure and runtime limiter failure leaving the dry path intact;
  - effects during an audible handover.
- **`scripts/rack-browser-check.ts`** (real worklet, OfflineAudioContext):
  - **Ceiling:** two decks driven to +1.6 dBFS with echo, reverb, riser and impact firing measured -0.9995 dBTP. Quiet decks with every effect measured -6.71 dBTP.
  - **Determinism:** three renders in separate contexts were bit-identical.
  - **No effects:** the render equals the pre-3b render (DeckMixer straight to the output) delayed by exactly 72 frames, with max error 0.
  - **FX off:** from 50 ms plus 72 frames after the request, the output equals the no-effect render, with max difference 0.
  - **Runs:** the check passed 10 of 10 consecutive runs (exit 0). `npm run build`, `npm test` (884 of 884), `npm run check` and `npm run check:browser` passed (exit 0).

**NOT TESTED:**
- listening and physical output;
- a live (non-offline) AudioContext under load, and the worklet's real-time CPU headroom;
- the Studio FX buttons driven in a browser;
- the phone stream with the limiter in the path;
- Safari, Firefox, macOS and Linux.

## Inc 4: phone FX off, performance status and engine intents

**Source files:**
- New: `web/perform-intents.ts`, `web/phone-performance.ts`.
- Changed: `web/phone-protocol.ts`, `web/phone.ts`, `web/phone.html`, `web/studio.ts`, `web/app.ts` (refuses the new command), `web/fx-rack.ts` (`cancel`), `src/player.ts` (`cancelEngineEffect`), `src/dj.ts` (the intent entry).
- Tests: `tests/perform-intents.test.ts`, `tests/phone-performance.test.ts`, additions to `tests/phone-relay.test.ts` and `tests/rack-3b.test.ts`, and a phone-page step in `scripts/phone-browser-check.ts`.

`scripts/phone-relay.ts` is unchanged. No route was added and no guard was touched.

### Phone: one command, read-only status

- **Command.** `{command: 'fx-off'}` is added to the phone allowlist. It takes no other key, so `enabled`, `side` and every other field are refused. It crosses the relay like every phone command: same-origin JSON, the phone Host guard and the 2 KiB control limit, all unchanged. The phone can only turn effects off. There is no phone FX on, and jumps, cues, loops, rolls and effects stay PC-only. The parser refuses all of them, including a `perform` wrapper.
- **Studio handling.** On the set page, Studio acts only when the rack is active and FX are on. It then sends the same manual `{type: 'perform', action: {kind: 'fx-off'}}` request as the FX off button. It never clicks the toggle, so a repeated or late phone command can never turn FX back on. Otherwise it answers `FX already off`, `ignored: the effect rack is not active` or, on the legacy DJ page, `ignored: FX off needs the Studio set page`.
- **Status.** The existing DJ status carries three optional fields:
  - `performance`: plain words, at most 240 characters. It covers the limiter state, FX on or off, the active loop or roll per deck, what is prepared (deck moves and effects) and what is audible. A DJ-owned effect is marked `(DJ)`. Titles, paths and refusal reasons are never included.
  - `fxOff`: the rack is off.
  - `canFxOff`: the rack is active and FX are on.

  `sanitizeDjStatus` bounds the text and makes both flags strict booleans. An older DJ page simply sends none of them. `web/phone-performance.ts` builds the line from `snapshot().performance`.
- **Phone page.** A read-only line sits under Now playing, and an **FX off** button sits beside Next and Auto. The button is hidden unless the DJ page reports these fields. While FX are off it reads *FX: off (turn on at the PC)* and is disabled.

### Engine intents for S24 (`web/perform-intents.ts`)

The module is pure. It reads no clock, sets no timer and draws no unseeded randomness. **Nothing calls it automatically in this increment**; a Node test asserts that only `src/dj.ts` references the gate outside tests. S24 will schedule intents.

| Intent | Becomes (DJ owner) | Default when unspecified |
| --- | --- | --- |
| `sweeten-echo` (`beats` 1 or 2, `delay` 0.5 or 0.75) | `echo-throw`, bar-quantized | 1 beat; delay 1/2 or 3/4 beat from the seeded draw |
| `sweeten-reverb` (`beats` 1 or 2) | `reverb-throw`, bar-quantized | 1 beat |
| `riser-into-drop` (`bars` 2 or 4) | `riser` ending on a downbeat | 4 bars |
| `impact-on-downbeat` | `impact` on the next bar line | none |
| `teaser-cue` (`slot` 0-7) | nothing yet: refused `not-wired` (a playhead move waits for S24 deck arbitration) | off by default |

- **Order of checks.** Each request is checked in this order. The first failing check refuses it, and the rack is not called.
  1. Shape (`invalid`).
  2. **Hold** (`held`). Hold suppresses every intent, whatever the policy.
  3. The **master switch** (`disabled`). It is **off by default**.
  4. The per-kind switch (`kind-disabled`).
  5. The teaser (`not-wired`).
  6. FX off (`fx-off`).
  7. A **measured grid** on that deck (`no-measured-grid`). Analysis or dossier grids count; a requested pack grid or a stopped deck is refused.
  8. A **manual lease** on the slot (`manual-owned`).
  9. The per-set cap (`over-cap`).
  10. The rate limits (`rate-cap`).

  Only then is the action executed once through `SmallPlayer.engineEffect()`. The rack still has the final word, and its own refusals are mapped to `manual-owned`, `fx-off`, `busy`, `rate-cap`, `over-cap` or `rack`.
- **Default policy and caps.**
  - At least 8 s between any two prepared intents.
  - At most 2 echoes, 2 reverbs, 1 riser and 2 impacts per 60 s.
  - At most 24 per set.
  - The teaser is off.

  A policy looser than `INTENT_CAPS` is refused, not clamped: minimum gap ≥ 4 s, window 30-600 s, ≤ 4 per kind, ≤ 64 per set. Rate limits count prepared intents only, including ones later withdrawn.
- **Withdrawal before audible.** `cancel(id)` asks `SmallPlayer.cancelEngineEffect(slot)`, which calls the new `FxRack.cancel(slot, 'dj')`. A withdrawal is allowed only while at least one render quantum (128 frames) remains before the effect's graph-clock start. The DJ can never withdraw a manual effect (`manual-owned`). The rack withdraws exactly what that effect scheduled:
  - the send and wet lane automation are restored to their state from before the effect, so an earlier effect's tail is untouched;
  - the echo's delay and feedback events from the start frame on are removed;
  - a one-shot is stopped before its start time, so it never plays;
  - the slot's busy time, lease and riser rate window return to what they were.

  Once an effect has started, the withdrawal is refused (`too-late`) and the effect plays out.
- **DJ entry.**
  - `DeterministicDj.engineIntent(gate, intent)` and `cancelEngineIntent(gate, id)` build the read-only `IntentContext` (graph frame, rate, Hold, FX off, rack owners and each audible deck's grid source) and call the gate.
  - `intentContext()` exposes the same context.
  - No code path in Studio or in the DJ's own loop calls these methods.

### Record shape `em.perform-intents.v1` (seeded, replayable)

`IntentGate.record()` returns `{schemaVersion, seed, policy, entries}`. Each entry holds:
- `seq` and an `id` of the form `intent-<seed>-<seq>`;
- `op`, which is `request` or `cancel`;
- `frame` and the `intent`;
- the resolved rack `action`, with seeded defaults filled in;
- `outcome`, which is `prepared`, `refused` or `cancelled`;
- `reason` and `detail`;
- `fx` (slot, start, close and end frames);
- the decision `context`;
- the executor's answer in `execution`;
- `target`, for a cancel.

The only randomness is `intentDraw(seed, seq)`, a mulberry32 step, which picks an unspecified echo delay. `replayIntentRecord(record)` feeds each entry's recorded context and answer back through a fresh gate and must reproduce the entries exactly. Replay assumes the policy was not switched mid-run, because switch changes are not journaled. The journal keeps the latest 512 entries. `intentReport(record)` gives one plain-word line per decision and says that nothing is scheduled automatically.

### Limits

- The intents are a surface only. Nothing is autonomous, and none of it has been listened to.
- `teaser-cue` is refused until S24.
- The plan's "pure echo/riser/impact/roll renderers match OfflineAudioContext" acceptance item was **not** done in this increment. No new browser render check was added for intents or for withdrawal.
- Withdrawal is checked on the Web Audio call recorder only.
- **Rack observation (not changed here).** When a new echo or reverb is requested while the previous one's tail is still running, but quantized at or after that tail's end, `Lane.setAutomatic` replaces the old curve and drops that wet return to 0 at the request time. The busy check makes this rare, and the tail by then is near its end. It is unchanged from 3b and is noted for S24.
- WSOLA 0.85-1.15, the -1 dBTP ceiling, pair search (off by default), relay auth and the DJ route allowlist are unchanged.

### Evidence (Windows 11, Node 26, Chromium 151)

- **`tests/perform-intents.test.ts`** (8 tests):
  - strict shapes;
  - the default master switch is off, and loose policies are refused;
  - Hold suppresses every kind, and the off switch stops new intents;
  - lease, FX off, grid and teaser refusals happen before anything executes, and rack refusals are mapped;
  - the minimum gap, per-kind window and per-set cap;
  - withdrawal before the start, and `too-late` after it;
  - identical journals for the same seed, exact replay of a JSON round-tripped record, and seeds changing only the defaults;
  - a source scan finds no timers or clocks, and only `src/dj.ts` uses the gate.
- **`tests/rack-3b.test.ts`** (3 new tests, on the call recorder):
  - a DJ impact withdrawn before its start is stopped at or before its start time and frees the bus, and a DJ echo withdrawn frees the slot at once;
  - a started effect is refused;
  - the DJ cannot withdraw a manual throw, and a manual lease refuses the intent before execution;
  - through `DeterministicDj`: the master switch, a requested-grid refusal, execution as the `dj` owner, withdrawal, Hold refusal, and no effect appearing as time advances.
  - The existing phone allowlist test now allows `fx-off` in the protocol file only.
- **`tests/phone-relay.test.ts`** (2 new tests):
  - the parser accepts `fx-off` and refuses `fx-on`, `fx-off` with any extra key, and every perform kind;
  - status sanitising of `performance`, `fxOff` and `canFxOff`;
  - over the real relay: 403 for non-JSON, a foreign origin and cross-site requests; 413 over the limit; 503 with no DJ; 202 with SSE delivery of `{"command":"fx-off","id":1}`; 400 for the refused shapes;
  - the performance status reaches the phone sanitized.
- **`tests/phone-performance.test.ts`** (2 tests):
  - the line's contents, the 240-character bound and that no reason text leaks;
  - a source check that Studio's handler is one-way, never clicks the toggle and never turns FX on.
- **`scripts/phone-browser-check.ts`** (Chromium, mocked status, 390 px phone page):
  - the FX button stays hidden until the status reports it;
  - the performance line renders;
  - a tap posts exactly `{"command":"fx-off"}`;
  - with FX off, the button shows *FX: off (turn on at the PC)* and is disabled;
  - FX on is never posted.

**NOT TESTED:**
- a real phone;
- listening and physical output;
- the Studio handler driven end-to-end in a browser (status and command are checked separately);
- any autonomous use of intents (none exists);
- Safari, Firefox, macOS and Linux.
