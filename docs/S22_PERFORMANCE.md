# S22 performance controls

Slice: EMF-S22 (shown to the owner as S19): beat sync, quantize and nudge, hot cues, beat jump, slip loops and a beat-synced effect rack, all on the one transport and tempo map that Auto uses. The increment plan is the owner-local planner output `local/s22-plan.md`. It is not published, so this page keeps the public contract for each increment as it lands. Status lives in the [campaign](campaigns/EMF_INITIAL_INFRASTRUCTURE.md) and [Current Tasks](CURRENT_TASKS.md).

These rules hold for every increment: one audio clock and one playback owner; requested, prepared and audible state stay separate; no automatic hard cut; WSOLA stretch stays within 0.85-1.15; true-peak ceiling is -1 dBTP; browser code is portable. **Listening NOT TESTED.**

## Effect rack and limiter (S22 increment 3a)

**Status:** built in isolation on `work/emf-s22-inc3a-fx`. It is **not wired** into `src/player.ts` or `web/studio.ts`. Increment 3b inserts preMaster → limiter → output into the player graph.

**Source:** `web/true-peak-limiter.ts` (the DSP core, which imports nothing), `web/true-peak-worklet.ts` (the AudioWorkletProcessor), `web/fx-sources.ts` (seeded generators), `web/fx-rack.ts` (`FxRack`). Two small export-only edits support them. `Lane` and a read-only `postLifetimeTap()` are now exported from `web/deck-mixer.ts`. `TRUE_PEAK_PHASES` is now exported from `src/audio-analysis.ts`. Neither change alters behaviour.

### Graph

source taps → per-source send lanes → echo bus (Delay ≤ 2 s, low-passed feedback loop) and reverb bus (Convolver with a generated impulse response) plus one-shots (noise riser, impact) → rack sum → trim -3 dB → preMaster (summed with the dry decks at `rack.input`) → true-peak limiter (AudioWorklet) → `rack.output`. Volume, mute and the stream tap stay downstream of `rack.output`.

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

- `tests/fx-rack.test.ts` (Node, 18 tests):
  - Limiter: hostile inputs (full-scale and Nyquist squares, fs/4 inter-sample overs, a ±1 pattern, +6 dB noise, bursts, gated overs, a one-sided over, 44.1 kHz) measure ≤ -1 dBTP + 0.05 on the independent `analyzeAudio` meter. Below the ceiling, output equals input delayed within 1e-6 with a minimum gain of exactly 1. Output is deterministic and independent of block size.
  - Worklet processor: the ready path, plus core-failure reporting and dry passthrough.
  - Generators: byte reproducibility and caps.
  - Rack (on a scheduling double): echo delay within ±1 frame, send closed at N beats, tail ≤ 8 s, FX off within 50 ms with a ramp, caps, leases, native-failure rollback, worklet load failure and runtime failure leaving the rack disabled with the dry path intact.
- `scripts/fx-browser-check.ts` (Chromium, real worklet, OfflineAudioContext; part of `check:browser`):
  - The worklet modules are servable.
  - Latency measured 72 frames, and the identity error below the ceiling is 0.
  - Hot fixtures (+3.5 dBFS squares and inter-sample overs) with echo, reverb, riser and impact all firing measured -1.000 dBTP at the master, and two renders were bit-identical.
  - Echo measured 16875 frames against 16875 expected.
  - A 2-beat throw closed at 2 beats, and the 8 s tail was forced shut.
  - FX off was silent within 50 ms plus latency, and ramped rather than cut.
  - Riser measured -15.00 dBTP and impact -12.00 dBTP at the rack output.
  - A missing worklet module left the rack disabled with the dry path bit-identical.

**NOT TESTED:**

- Listening, physical output, real-time (non-offline) CPU headroom of the worklet.
- Safari, Firefox, macOS and Linux worklet behaviour.
- Player and Studio integration (increment 3b).
