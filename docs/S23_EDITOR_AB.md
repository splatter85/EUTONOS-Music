# EMF-S23 transition editor, blind A/B and rating-driven learning

Status: merged into local main at `8eb0bb4` (display S21; not pushed; [handoff](handoffs/EMF-S23-HANDOFF.md)). Windows only. Engineering checks only: **listening, a real phone and real devices are NOT TESTED**. Counts of choices and ratings are never a listening result.

S23 adds four owner tools on top of the [S21 transition planner](S21_TRANSITION_PLANNER.md) audition panel (engine increment 8) and the learning path (increment 6). None of them changes what the live DJ does unless the owner pins a handover or Learning is on and there are A/B choices. With no pins, no A/B data and default settings, the live plan record is bit-identical to before (a Node test compares the records).

## 1. Transition editor (pins), `transition-pins@1`

**What the owner does.** In the Studio set page, open *Audition a handover*, list the candidates for a pair and press **Pin for this pair** on one row. The filter (*all*, *bridges*, *no bridges*, *layered entries*, *beatmatched*) narrows the engine's own candidate menu. These are the bounded parameters: a pin is always one of the engine's listed candidates, so its bridge, entry style and explore-menu choice are all fixed. A cut is never offered and never stored. **Unpin** removes the pin.

**What the live DJ does.** When it plans a handover from song A to song B, the player looks up an active pin for the pair key `<A audio SHA-256>:<B audio SHA-256>`. Direction matters. Precedence is: an owner recipe choice, then a pin, then pair search L0/L1 (off by default), then the policy ladder L2/L3.

A pinned candidate is planned through the existing exact-candidate call, `chooseSetTransition({candidate})`. It is pre-checked by the evaluator exactly like the pair search, and its exit must still be ahead of the playhead and covered by audio.

The pin is refused, and the ladder chooses as usual, when any of these hold:
- no pre-check is available;
- the pin was made at another sample rate (its entry frame is rate-specific);
- whole-song analysis is missing;
- the planner refuses it;
- the pre-check is not PASS or WARN;
- the exit has passed.

When the pin is refused, the plan record says so in plain words, `The pinned handover <key> could not be used (<reason>); the ladder chose this one instead.`, and lists `pinned <key>` under `rejected`. A refused pin never triggers the "cut after failed pre-check" rung.

A used pin records `mode: 'manual'` and `seed: null`. The why line reads `Pinned by the owner (transition-pins@1): <key>, pre-checked now (...); listening NOT TESTED.` A pinned handover carries no learning record and does not advance the explore seed.

**Storage.** A pin lives in the PC file `local/transition-pins/pins.json`. Its relay route, `GET|POST /api/dj/pins`, is in the DJ route allowlist only, with the same token and DJ-origin rules as the other DJ routes. The phone protocol and phone allowlist are unchanged. A localStorage cache, `eutonos-music.transition-pins.v1`, holds the same pins in the browser.

The pins merge per pair, and the newest `updatedAt` wins. Unpin is a tombstone (`active: false`), so it travels like any edit. An unconfirmed edit stays pending and is pushed on the next sync.

The file is written atomically. Symlinks and junctions are refused. Caps are 256 pairs and 160 KiB of pins (the worst-case full store fits); the relay body cap is 162 KiB.

```json
{"version": "em.transition-pins.v1", "updatedAt": "2026-11-25T10:00:06.000Z", "rev": 1,
 "pins": {"<sha256 A>:<sha256 B>": {
   "candidate": {"recipe": "blend", "exitBar": 40, "entryFrame": 96000, "bars": 16, "lastRung": false},
   "key": "<engine-candidates@1 key>", "sampleRate": 48000, "active": true, "updatedAt": "2026-11-25T10:00:05.000Z"}}}
```

`exitBar` is the generator's 0-based A bar. The panel shows it 1-based.

## 2. Queue reorder suggestion, `queue-reorder@1`

*Suggest a queue order* analyses the playing song and the queued songs one at a time, keeping only their dossiers and grids. It scores every ordered pair with the engine's read-only `scorePair` hook (the best stage-1 model score). It then shows the order with the highest summed score along *playing → head → … → last*, with the before and after totals and the moved songs marked. A pair with no candidate counts 0 and is listed as unscored.

Up to 12 movable songs are solved exactly with a Held-Karp dynamic programme. Node tests check the result against brute force. From 13 to 40 movable songs it uses a greedy path improved by 2-opt, marked *approximate*. Above 40 it makes no suggestion. Ties keep the current order.

Suggesting is read-only. **Apply** sends ordinary manual `reorderQueue` commands in sequence through the page's DJ request path, so automation can never reorder. Apply is off when:
- Hold is on (Apply stops if Hold turns on mid-way);
- the queue changed since the suggestion;
- nothing would change.

The playing song is never in the queue. When a Next is armed, or a handover is being prepared or scheduled, the queue head stays first.

The offline estimate uses the audition's exit floor (the second half of A), not the live playhead. The live plan can therefore differ from the modelled one.

## 3. Blind A/B, `blind-ab@1`

Tick **A/B** on two listed candidates and press **Start blind A/B**. Both are pre-checked and rendered offline through the audition path. If either clip does not pass, the round does not start.

A seeded order (mulberry32, `seed` stored) assigns the two candidates to *Clip 1* and *Clip 2*. Until the owner chooses **Clip 1**, **Clip 2** or **No preference**, the page shows only those neutral labels: no candidate name, key or recipe.

The choice is recorded first, and only then does the page reveal which clip was which. The A/B follows the audition refusal rules: it is refused while the set plays or is paused, and it uses the separate preview context with the single-output claim.

**Record** `em.ab-choice.v1`. It has exact fields and no free text. `winner` must follow from `order` and `choice`, `order` from `seed`, and `id` from its inputs, and parsing refuses anything else. `settings` is the booth settings stamp, or null.

```json
{"version": "em.ab-choice.v1", "protocol": "blind-ab@1", "id": "ab-…", "pair": "<sha256 A>:<sha256 B>",
 "candidates": [{"key": "…", "recipe": "blend", "overlapBars": 16, "tempo": "native", "exitSection": "outro", "entrySection": "intro"},
                {"key": "…", "recipe": "fallback-crossfade", "overlapBars": 1, "tempo": "native", "exitSection": "outro", "entrySection": "intro"}],
 "band": "normal", "seed": 123456, "order": [1, 0], "choice": "second", "winner": "<candidate key>", "settings": null,
 "at": "2026-11-25T09:00:05.000Z"}
```

Records are POSTed to `/api/dj/ab`, which is in the DJ allowlist only. Each one is appended to `local/transition-ab/choices.jsonl` (deduplicated by id, 2 MiB cap, 8 KiB per line). Records that have not been confirmed wait in a browser queue, `eutonos-music.ab-choices.v1`, and are retried.

`GET /api/dj/ab` returns `em.ab-choice-log.v1`: the entries plus `abStats`, which gives totals, decisive and no-preference counts, a first-slot win count as an order-bias check, and per-family wins and losses. Any group under 5 is flagged `insufficient`. Scripts can read the same data through `AbChoiceFile` and `abStats`.

## 4. Rating-driven learning with A/B input, `ab-weights@1`

A/B choices feed the existing prior snapshot builder (`engine-learning@1`), alongside ratings. The relay rebuilds the snapshot after each new rating or new A/B choice, and `npm run transitions:priors` rebuilds it by hand.

Each decisive choice counts once, as a pairwise preference:

| Arm | Observation added | Reason |
| --- | --- | --- |
| Arms only the winner has (e.g. `family:blend`) | n += 1, s += **0.75** | the value of a "like" rating: a win is at most as strong as one like |
| Arms only the loser has | n += 1, s += **0.25** | between "ok" (0.4) and "dislike" (0): a loss is weaker evidence than a dislike |
| Arms both share (same tempo, entry, sections) | nothing | the choice says nothing about them |

A *No preference* choice, a cut and a malformed record add nothing. A/B input never touches the global mean, tags or calibration. Every term then passes through the unchanged bounds:
- the posterior term is clamped to **±20%**;
- explore draws are capped at **at most 1 in 4** handovers;
- the Beta prior shrinks small samples toward neutral.

A/B input can therefore never move a candidate further than ratings can. With no A/B choices the snapshot is byte-identical to before. `source.ab` and `source.abWeights` appear only when at least one choice counted.

**Off switch.** This is the booth **Learning** setting. When it is off, the live DJ ignores the priors (no "learned" selection); records are still stored.

**Report.** `npm run transitions:preferences [-- --json] [--root DIR]` is read-only. It prints:
- A/B totals, the slot check and per-family counts;
- rated plans, the prior hash and its rating and A/B counts;
- per-arm posteriors;
- the Learning switch and the active pin count.

Any group under 5 samples prints **insufficient data** instead of a number.

## Checks run (Windows only)

- **Node tests:**
  - `tests/transition-pins.test.ts`: schema, merge, caps (including worst-case size), file, relay and store.
  - `tests/transition-pins-player.test.ts`: the pinned plan through the exact-candidate call and pre-check, a failing pin falling back with a note, sample-rate and far-exit refusal, and bit-identical defaults.
  - `tests/queue-reorder.test.ts`: Held-Karp against brute force, the fixed head, ties, the approximate path, and apply through the real control contract.
  - `tests/ab-learning.test.ts`: seeded order, hidden labels, record strictness, stats, learning bounds with A/B input, shared arms, the off switch, file, relay rebuild, store, and the report's insufficient-data state.
- **Chromium:** `scripts/editor-ab-browser-check.ts` (appended to `check:browser`).
  - The editor lists candidates and pins, unpins and re-pins one.
  - A blind A/B completes with names hidden until the choice, and the logged record is `em.ab-choice.v1`.
  - The A/B is refused while the set plays.
  - The reorder suggestion renders with totals; Apply is off under Hold and applies through the normal queue controls.
  - The relay is not running in this check, so pins and choices use the browser stores; the relay path is covered by Node tests.

## Limits and NOT TESTED

- Listening: NOT TESTED. A pin, an A/B choice or a higher modelled queue total is not evidence that anything sounds better.
- A pin needs the live output at the sample rate it was pinned at (the audition context's rate). Otherwise it is refused with a note.
- The reorder estimate uses the offline exit floor, not the live playhead. It may disagree with the live plan.
- macOS and Linux: not run. Real phone, real audio devices and owner packs: not run.
- Owner decisions left open: the A/B weights (0.75 / 0.25), whether "ok" should stay 0.4, and whether pins should outrank pair search (they do now).
