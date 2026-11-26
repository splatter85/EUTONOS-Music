# EMF-S24 — autonomous performance (display name S20) handoff

**Campaign:** EMF / `campaign-emf-001`  
**Slice:** EMF-S24 (display name S20). Contract and behaviour: [S24 autonomous performance](../S24_AUTONOMOUS_PERFORMANCE.md).  
**Disposition:** COMPLETE for engineering scope on Windows (merged into local `main`). **Not pushed.** Listening, whether any gesture sounds musical, physical output, a real phone and other OSes are NOT TESTED.

**Environment:** PC, Windows 11, Node v26, Chromium (Playwright); Windows only  
**Source / integration:** feature commit `76817e7`, merged into local `main` as `da554b0ac1ed8843e5c02794eca07580ad97a657`.

**Publication/integration:** local main only; **NOT pushed**, no deployment, no server restart. This handoff is a docs-only commit on `work/emf-s21-s23-s24-handoffs`, not merged by its author. The coordinator owns merging it, plus board, RAM, NAV and acceptance updates (`docs/WORK_ITEMS.md`, `RAM/`, `NAV/` and `eutonos.*.json` were not touched).

## Delivered

- **Booth setting `autonomousPerformance`**, off by default ("DJ decides" means off). It acts only when the setting is on and Auto runs on the Studio set page. Older settings files parse; the key enters the stamp only when pinned, so earlier stamp ids are unchanged.
- **`web/autonomous-performer.ts`**, a pure, seeded performer that reads no clock and touches no audio. Each Studio snapshot tick gives it the playing deck's next bar line, Hold, FX off, manual ownership, handover state and a structure plan. Every gesture goes through the S22 intent gate (`DeterministicDj.engineIntent`), which keeps its own checks.
- **Gestures:** echo or reverb throw on a phrase's last bar (seeded choice), riser requested 4 bars before a drop, impact on a drop's first downbeat, and a teaser cue.
- **Plan** from `SmallPlayer.performerOpportunities` and the S21 increment 8 read-only hooks (`engine-hooks@1`); section labels are heuristics.
- **Teaser cue wired** (`web/teaser-render.ts`, `SmallPlayer.engineTeaser` / `cancelEngineTeaser`): 2 beats of the next song at -6 dB or less, spliced in on the next bar line and back out at the shadow position (0 frames off in Node tests). It reuses the S22 slip-loop machinery. Refused, with nothing changed, when the other deck plays, a handover is busy or unknown, a manual move owns the deck, grids are unmeasured, tempi differ by more than 2%, keys clash, a span is silent, the song ends too soon or the next song was not decoded for this pair.
- **Stops:** Hold, FX off (the phone's existing fx-off stays the kill switch), Auto off or the setting off withdraw every not-yet-audible performer intent. Hold in the Studio withdraws at once.
- **Records:** `em.autonomous-performer.v1` for each acting tick, with the gate's own journal; `replayPerformerRecord` must reproduce the original exactly.
- **Studio:** an "Autonomous performance" row in the shared booth settings card and a read-only `#set-autonomous-status` line.

## Caps and defaults (all engineering guesses)

| Limit | Value |
| --- | --- |
| Minimum gap between gestures | 16 s |
| Per kind | 1 per 120 s |
| Per set | 12 |
| Sweetening | 1 per song |
| Teaser | 1 per 4 songs; never on the opening song or in the last 16 bars |

Also: nothing while another performer intent is pending, while you hold a rack slot or a manual deck move exists, during an audible two-deck handover, or without a measured grid and a plan. Each bar line is tried once. Inputs and decisions cap at 2048 each, the gate journal at 512.

## Unchanged

No hard cuts (every new junction is an equal-gain splice over identical samples, a baked equal-power crossfade or an equal-power splice); WSOLA 0.85-1.15; -1 dBTP ceiling with the limiter in the path; `scripts/phone-relay.ts`, `web/phone-protocol.ts`, relay auth and the phone allowlist; pair search off by default. With the setting off, no performer is created and output is unchanged (bit-identical in the browser check).

## Owner decisions taken by default (pending owner confirmation)

- `autonomousPerformance` defaults off.
- The phone settings page also shows the row (shared settings card). Keep it or hide it on the phone?
- Teasers come with the setting. Should they be a separate opt-in?
- The gap/cap defaults above (16 s gap, 1 per kind per 120 s, 12 per set, 1 sweetening per song, 1 teaser per 4 songs, teaser at most -6 dB and 2 beats) are guesses that need tuning at a stable listening point.
- Learning from ratings is **not wired** for the performer: it does not read the priors or ratings and no gesture is rated. Exploration is only the seeded echo-or-reverb choice.

## Verification

| Check | Result | Scope |
| --- | --- | --- |
| Node unit tests at the S24 merge `da554b0` | **919 of 919 pass** | includes `autonomous-performer`, `teaser` and the updated `perform-intents` tests |
| `npm run check` and `npm run check:browser` on combined main after the S23 merge (`8eb0bb4` era) | **both exit 0** | Windows 11; includes `scripts/autonomous-browser-check.ts` |
| Worker run of the autonomous browser check | 10 runs, all exit 0 | Chromium, OfflineAudioContext, real `PlayerMaster` with true-peak worklet and rack |

The browser check has the performer drive a hot deck over three fixture songs (riser, echo and impact prepared, one riser refused by the rate cap), keeps the master at or below -1 dBTP (0.05 dB analyzer tolerance), renders three bit-identical runs, and shows zero gate calls and a bit-identical render with the setting off. Teasers are not rendered there (they need the full `SmallPlayer`); they are covered by the Node tests against the Web Audio call recorder. Later commits `53f36a8`, `97e57be` and `2f8446d` from another session landed after that gate run and were not covered by it.

## Known open items

- Plan refresh happens only when the playing song or queue head changes; it decodes the queue head and keeps only that song warm.
- Section labels are heuristics; a song without measured sections or drops gets only phrase-end sweetening at the engine's best exit.
- If the Studio tick lands in the last 100 ms before a bar, the rack places the effect one bar later; the journal records the actual frame.
- Teasers play the next song at native speed with no key shift.
- No UI for the per-kind switches; only code options exist.
- The S22 edge (a new echo or reverb quantized at or after a running tail's end can drop the wet return) is unchanged.

## NOT TESTED

Listening and whether any gesture sounds musical; physical output; a live `AudioContext` under load; the Studio setting row and status line driven by a person in a browser; the phone settings row; a real phone; Safari, Firefox, macOS and Linux. **macOS/Linux: NOT RUN.**

## Next handoff

**Exactly one next slice:** owner listening and qualification of the integrated build at a stable build point (S10-style, with the [S10 listening scorecard](../S10_LISTENING_SCORECARD.md)), on the actual Windows PC with real songs, covering autonomous performance on and off. That is also where the pending defaults above can be tuned.

**Still not done:** push, coordinator merge of this handoff, board/RAM/NAV/acceptance updates, listening, real-device checks and other OSes.
