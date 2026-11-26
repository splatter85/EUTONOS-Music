# EMF-S22 — performance controls (display name S19) handoff

**Campaign:** EMF / `campaign-emf-001`  
**Slice:** EMF-S22 (display name S19 performance controls). Contract and per-increment detail: [S22 performance controls](../S22_PERFORMANCE.md).  
**Disposition:** COMPLETE for engineering scope on Windows (all increments merged into local `main`). **Not pushed.** Listening, physical output, a real phone and other OSes are NOT TESTED.

**Environment:** PC, Windows 11, Node v26, Chromium 151 (Playwright); Windows only  
**Source / integration:** merges into local `main`, each with its feature commit:

| Increment | Feature commit | Merge into local main |
| --- | --- | --- |
| 2a hot cue store | `b053262` | `2d5bc9f` |
| 3a true-peak limiter, seeded generators, `FxRack` | `c349874` (+ determinism fix `a0ca771`) | `fcbec48` |
| 1 transport map, quantize, beat jump, grid nudge | `88a1bee` | `536fc4d` |
| 2b hot cues, slip loops, beat roll, live nudge | `d7af44b` | `268d601` |
| 3b rack and limiter in the set player and Studio | `e1bfa41` | `2a729d9` |
| 4 phone FX off, performance status, engine intents | `cdf7a8a` | `8de4a75` (combined main tip when this handoff was written) |

**Publication/integration:** merged into **local main** only; **NOT pushed**, no deployment, no server restart. This handoff is a docs-only commit on `work/emf-s22-handoff`, not merged by its author. The coordinator owns merging it, plus board, RAM, NAV and acceptance updates (`docs/WORK_ITEMS.md`, `RAM/`, `NAV/` and `eutonos.*.json` were not touched).

## Delivered, per increment

- **2a, hot cue store (data only).** Schema `em.hot-cues.v1` (`web/hot-cues.ts`): songs keyed by audio SHA-256, up to 8 cue slots each, a bounded grid offset, newest-`updatedAt`-wins merge per song. Browser `localStorage` plus `local/hot-cues/cues.json` through the relay (`scripts/hot-cue-file.ts`), and DJ-only `/api/dj/cues` GET/POST. No UI, no audio.
- **3a, effect rack and limiter (isolated).** `web/true-peak-limiter.ts`, `web/true-peak-worklet.ts`, `web/fx-sources.ts`, `web/fx-rack.ts`: BS.1770-5 4x true-peak limiter at -1 dBTP, no makeup gain; seeded riser, impact and reverb impulse generators; echo/reverb buses; binary-tree summing so offline renders are bit-identical.
- **Inc 1, transport.** One transport map per set deck (`web/transport-map.ts`); Studio Performance row (`web/perform-controls.ts`): beat jump 1/2/4/8/16/32 beats, quantize next beat / next bar / off, jump back/forward/cancel, grid nudge, requested/prepared/audible readouts. Transactional 10 ms equal-power splice; DJ arbitration (re-select while preparing, cancel and re-plan once while scheduled, refuse once audible).
- **Inc 2b, cues, loops, roll, live nudge.** Control actions `cue-set`, `cue-trigger`, `cue-clear`, `loop`, `roll`, `release`, `live-nudge`, `live-nudge-reset` (manual only). Cue pads 1-8, slip loops (1/2, 1, 2, 4 beats, rendered ahead by `web/loop-render.ts`, exit at the shadow position), beat roll (1/2, 1/4, 1/8 beat), live nudge by dyadic speed bend.
- **Inc 3b, rack in the player.** `web/player-master.ts`: per-deck outputs, preMaster, rack, limiter, output, with fan-in at most 2 on every node; echo throw, reverb throw, riser, impact and FX off/on as manual actions and a Studio FX row; snapshot `performance.rack`; limiter delay subtracted from readouts.
- **Inc 4, phone and engine hooks.** Phone allowlist gains `fx-off` only, plus read-only `performance` / `fxOff` / `canFxOff` status. `web/perform-intents.ts` is a pure, seeded, replayable intent gate for S24 (`sweeten-echo`, `sweeten-reverb`, `riser-into-drop`, `impact-on-downbeat`, `teaser-cue`), with withdrawal via `FxRack.cancel`. Nothing calls it automatically.

## Caps and limits

- **Jump/cue:** fires at least 100 ms ahead; target at least one bar before the end; 10 ms splice; grid nudge in 5 ms steps, ±50 ms per song, saved.
- **Slip loop:** auto-exit after 8 bars (32 beats) and at most 32 s; **beat roll** 1 bar; caps shrink near the song end so one bar always follows; a loop that cannot fit is refused. Loop passage is rendered on the main thread (at most 32 s of audio).
- **Live nudge:** 5 ms steps, ±50 ms total, bend at most 2% (about 0.35 semitone); held in memory per deck and song, never saved; cannot be withdrawn once scheduled.
- **Hot cue store:** 8 slots per song, 512 songs, 256 KiB serialized.
- **Rack:** trim -3 dB; at most 4 sources; echo feedback at most 0.45, wet at most 0.5, delay 128 frames to 2 s, tail at most 8 s; reverb impulse response at most 4 s; riser 2/4/8 bars, peak at most -12 dBTP, one per 8 bars; impact at most 2 s, peak at most -9 dBTP; effect actions at least 100 ms ahead; refusals are returned as values.
- **Limiter:** `max(12, round(1.5 ms x rate))` frames of latency, i.e. 72 frames at 48 kHz (66 at 44.1 kHz). Readout positions subtract it; transition frames and deck-move audible switching stay on the graph clock and are 1.5 ms ahead of what is heard.
- **Intents (S24 surface):** master switch off by default; at least 8 s between prepared intents; per 60 s at most 2 echoes, 2 reverbs, 1 riser and 2 impacts; at most 24 per set; looser policies are refused, not clamped; withdrawn intents still count toward rate limits.
- **Unchanged:** WSOLA 0.85-1.15 limits, the -1 dBTP ceiling, pair search (off by default), relay auth and the DJ route allowlist.

## Owner decisions taken by default (not yet confirmed by the owner)

- A jump in processed (time-stretched) or rate-ramped audio is **refused**; a requested (unmeasured) grid is allowed but labelled "requested grid (not measured)".
- Defaults: jump 4 beats, quantize next beat.
- Cue snap is to the **nearest** beat or bar line.
- Loop auto-exit 8 bars / 32 s; roll 1 bar.
- Live nudge persists until reset (in memory only); maximum 2% pitch bend.
- The rack and limiter exist in **set mode only**; authored A/B pair players have neither.
- The phone gets **FX off only**: no FX on, and no jumps, cues, loops or effects.
- Engine intents are **off by default**; `teaser-cue` is refused (`not-wired`) until S24 supplies deck arbitration.
- Withdrawn intents count toward rate limits.

## Verification

| Check | Result | Scope |
| --- | --- | --- |
| Node unit tests on main | **899 of 899 pass** | includes `transport-map`, `perform`, `perform-2b`, `fx-rack`, `rack-3b`, `perform-intents`, `phone-performance`, `hot-cues` and additions to `phone-relay` |
| `npm run check` on combined main `8de4a75` | **exit 0** | Windows 11, Node 26 |
| `npm run check:browser` on combined main `8de4a75` | **exit 0** | Chromium 151; includes the perform, perform-2b, fx and rack browser checks (OfflineAudioContext, real worklet) and the phone browser check |

Per-increment browser evidence recorded in the guide: bit-identical offline renders for jumps, cues, loops and the rack; onsets within 1 frame of the grid; limiter -1.000 dBTP on hot fixtures (-0.9995 on the independent meter); the no-effect render equals the pre-3b render delayed by exactly 72 frames. See the evidence sections of [S22 performance controls](../S22_PERFORMANCE.md).

## Known open items

- The plan's check that renderer output for engine effects matches an `OfflineAudioContext` render was **not done**; withdrawal is verified on the Web Audio call recorder only.
- Possible 3b edge: a new echo or reverb requested while the previous tail runs, but quantized at or after that tail's end, makes `Lane.setAutomatic` replace the old curve and drop the wet return to 0 at request time. Rare (busy check), unchanged, noted for S24.
- Loop passages render on the main thread when requested.
- WSOLA limits and the true-peak ceiling are unchanged.
- The band split's new summing order may move S21 choreography output by float ULPs.

## NOT TESTED

Listening and physical output (no audio from this slice has been heard by anyone); a live (non-offline) `AudioContext` under load; the limiter's real-time CPU headroom; a real phone; the Studio pads, FX buttons and the phone FX-off handler driven end-to-end in a real browser; the phone stream with the limiter in the path; Safari, Firefox, macOS and Linux. **macOS/Linux: NOT RUN.**

## Next handoff

**Exactly one next slice:** **EMF-S21 increment 8, the audition panel** (PC), then S24 autonomous performance, then S23 transition editor. Owner S10 listening remains an open gate and should cover the S22 controls on the actual PC.

**Still not done:** push, coordinator merge of this handoff, board/RAM/NAV/acceptance updates, listening, real-device checks and other OSes.
