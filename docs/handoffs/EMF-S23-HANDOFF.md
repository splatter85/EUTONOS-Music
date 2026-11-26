# EMF-S23 — transition editor, blind A/B and A/B learning (display name S21) handoff

**Campaign:** EMF / `campaign-emf-001`  
**Slice:** EMF-S23 (display name S21). Contract and behaviour: [S23 editor and A/B](../S23_EDITOR_AB.md).  
**Disposition:** COMPLETE for engineering scope on Windows (merged into local `main`). **Not pushed.** Listening, whether any pin or A/B choice sounds better, physical output, a real phone and other OSes are NOT TESTED.

**Environment:** PC, Windows 11, Node v26, Chromium (Playwright); Windows only  
**Source / integration:** feature commit `15449d0`, merged into local `main` as `8eb0bb4ca6aea79321282d9d3c36737c6f676939`.

**Publication/integration:** local main only; **NOT pushed**, no deployment, no server restart. This handoff is a docs-only commit on `work/emf-s21-s23-s24-handoffs`, not merged by its author. The coordinator owns merging it, plus board, RAM, NAV and acceptance updates (`docs/WORK_ITEMS.md`, `RAM/`, `NAV/` and `eutonos.*.json` were not touched).

## Delivered

- **Transition editor, `transition-pins@1`.** In the audition panel the owner pins one of the engine's listed candidates for a song pair (key `<A sha256>:<B sha256>`, direction matters). A filter (all, bridges, no bridges, layered entries, beatmatched) narrows the menu. Cuts are never offered or stored. The live DJ plans a pin through the existing exact-candidate call and pre-checks it like pair search. Precedence: owner recipe choice, then pin, then pair search L0/L1 (off by default), then ladder L2/L3. A pin is refused (the ladder chooses, with a plain-words note and `pinned <key>` under `rejected`) with no pre-check, another sample rate, missing analysis, planner refusal, a non-PASS/WARN result or a passed exit. A refused pin never triggers the cut rung. A used pin records `mode: 'manual'`, `seed: null`, no learning record.
- **Pin storage.** `local/transition-pins/pins.json` through DJ-only `GET|POST /api/dj/pins`; browser cache `eutonos-music.transition-pins.v1`. Per-pair merge, newest `updatedAt` wins, unpin is a tombstone. Atomic write, symlink/junction refusal, caps 256 pairs and 160 KiB, relay body cap 162 KiB.
- **Queue reorder suggestion, `queue-reorder@1`.** Scores every ordered pair with the read-only `scorePair` hook; up to 12 movable songs solved exactly (Held-Karp, checked against brute force), 13-40 greedy plus 2-opt (marked approximate), above 40 no suggestion. Suggesting is read-only; Apply sends ordinary manual `reorderQueue` commands and is off under Hold, after a queue change or when nothing would change.
- **Blind A/B, `blind-ab@1`.** Two ticked candidates are pre-checked and rendered offline through the audition path; a seeded order shows only "Clip 1" and "Clip 2" until the choice (Clip 1, Clip 2 or No preference) is recorded, then reveals. Record `em.ab-choice.v1` (strict fields, winner and order derived), POSTed to DJ-only `/api/dj/ab`, appended to `local/transition-ab/choices.jsonl` (2 MiB cap, 8 KiB per line), with a browser retry queue. `GET /api/dj/ab` returns the log plus `abStats` (groups under 5 flagged insufficient). Refused while the set plays or is paused.
- **A/B learning, `ab-weights@1`.** A decisive choice adds a pairwise observation to the increment 6 prior snapshot: arms only the winner has get 0.75, arms only the loser has get 0.25, shared arms nothing. No preference adds nothing. Every term still passes the unchanged bounds (posterior term at most +-20%, explore at most 1 draw in 4, Beta shrinkage); the snapshot is byte-identical when there are no A/B choices. The booth Learning setting off makes the live DJ ignore priors. `npm run transitions:preferences [-- --json] [--root DIR]` is a read-only report.
- **Unchanged:** with no pins, no A/B data and default settings the live plan record is bit-identical to before (a Node test compares). Phone protocol and phone allowlist are not edited.

## Verification

| Check | Result | Scope |
| --- | --- | --- |
| Node unit tests on the S23 branch | **944 of 944 pass** | `transition-pins`, `transition-pins-player`, `queue-reorder`, `ab-learning` added |
| `npm run check` and `npm run check:browser` on combined main after the S23 merge (`8eb0bb4` era) | **both exit 0** | Windows 11 |
| Worker run of the editor/A-B browser check | 10 runs, all exit 0 | `scripts/editor-ab-browser-check.ts`, Chromium |

The browser check lists candidates, pins, unpins and re-pins; completes a blind A/B with names hidden until the choice and a logged `em.ab-choice.v1`; shows the A/B refused while the set plays; and renders the reorder suggestion with Apply off under Hold and working through the normal queue controls. The relay is not running there, so pins and choices use the browser stores; the relay path is covered by Node tests. Later commits `53f36a8`, `97e57be` and `2f8446d` from another session landed after that gate run and were not covered by it.

## Owner decisions taken by default (pending owner confirmation)

- Pin byte cap raised to **160 KiB** so the worst-case full store fits.
- A/B weights **0.75 (winner) / 0.25 (loser)** need approval; whether "ok" should stay 0.4 is open.
- "Bounded parameters" are implemented as a **candidate filter** over the engine's own menu, not free parameter editing.
- Pins outrank pair search but not an owner recipe choice.
- The draft [EMT taste assessment](../campaigns/EMT_TASTE_ASSESSMENT.md) needs reconciling with S23 (A/B and rating semantics).
- Earlier open items from S21: bridge keys are excluded by an active booth allow-list and get the default explore weight; whether a drum-loop pitch change is acceptable.

## Known open items

- A pin needs the live output at the sample rate it was pinned at (the audition context's rate); otherwise it is refused with a note.
- The reorder estimate uses the offline exit floor (second half of A), not the live playhead, so it can disagree with the live plan.
- Counts of choices and ratings are never a listening result.

## NOT TESTED

Listening, including whether a pin, an A/B winner or a higher modelled queue total sounds better; physical output; a live `AudioContext` under load; the Studio editor controls clicked by a person; a real phone; real audio devices and owner packs; Safari, Firefox, macOS and Linux. **macOS/Linux: NOT RUN.**

## Next handoff

**Exactly one next slice:** owner listening and qualification of the integrated build at a stable build point (S10-style, with the [S10 listening scorecard](../S10_LISTENING_SCORECARD.md)), on the actual Windows PC with real songs, using real blind A/B rounds to give the weights and defaults above evidence.

**Still not done:** push, coordinator merge of this handoff, board/RAM/NAV/acceptance updates, listening, real-device checks and other OSes.
