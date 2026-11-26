# S24 autonomous performance

EMF-S24 (shown as S20 in older owner notes) lets the set DJ add small performance gestures on its own: section-aware sweetening (echo or reverb throws, risers, impacts) and short teaser cues of the next song. It builds on the [S22 performance controls](S22_PERFORMANCE.md) and the read-only engine hooks in [S21](S21_TRANSITION_PLANNER.md). Merged into local main at `da554b0` (Windows only, not pushed; [handoff](handoffs/EMF-S24-HANDOFF.md)). Listening, a real phone and physical output are NOT TESTED.

## Switches

- **Booth setting `autonomousPerformance`** (`web/dj-settings.ts`, label "Autonomous performance"): the master switch. It is **off by default**. "DJ decides" means off. The setting is added to the schema without changing anything else. Earlier settings files still parse (the missing key reads as off). The key enters the settings snapshot and stamp only when pinned, so earlier stamp ids, including `DEFAULT_SETTINGS_ID`, are unchanged. It syncs through the existing PC settings file and relay like the other booth settings.
- **When it acts:** only when the setting is on **and** Auto runs on the Studio set page. With the setting off, nothing is created and the DJ is never called.
- **Per-kind switches:** `AutonomousPerformer({kinds: {echo, reverb, riser, impact, teaser}})` (all on by default). They map onto the gate's per-kind switches.
- **Stops:** Hold, FX off (including the phone's existing fx-off command, which stays the kill switch), Auto off or the setting off. Each one withdraws every performer intent not yet audible through `DeterministicDj.cancelEngineIntent`, and nothing new is requested. Pressing Hold in the Studio runs this at once, not at the next tick.

## Behaviour

`web/autonomous-performer.ts` is pure and seeded. It reads no clock, sets no timer and touches no audio. The Studio's snapshot tick hands it one snapshot at a time: the playing deck's next bar line (from `SmallPlayer.performerClock()`), Hold, FX off, manual ownership, the handover state and a structure plan. Every gesture goes through the S22 path `DeterministicDj.engineIntent`, so the intent gate still applies its own checks: Hold, FX off, measured grid, manual lease and caps.

The plan comes from `SmallPlayer.performerOpportunities(nextSongId)`. That call decodes and analyses the queue head, as `warmSetSong` does, and runs `engineOpportunities` from engine-hooks@1. `performerPlan()` turns the result into song-time targets:

- **Phrase ends:** each section end except the song's last, plus the engine's best exit.
- **Drops:** the first downbeat of each section labelled (or guessed) `drop`.
- **Teaser windows and source:** the engine's teaser windows in the playing song, and the loudest source section in the next song.

The section labels are heuristics, not musical claims.

| Gesture | Placement | Rack action |
| --- | --- | --- |
| Echo or reverb throw (seeded choice) | On the last bar of a phrase (bar line within half a bar) | 1-beat bar-quantized throw |
| Riser into drop | Requested 4 bars before a drop, so it resolves on the drop's first downbeat | 4-bar riser |
| Impact | On a drop's first downbeat | Bar-quantized impact |
| Teaser cue | Next bar line inside a teaser window, with room for the teaser plus a bar | 2 beats of the next song at -6 dB or less |

### Teaser cue

The `teaser-cue` intent is now wired. An intent naming `assetId` and `startSeconds` becomes a `TeaserAction`, which `SmallPlayer.engineTeaser()` executes and `cancelEngineTeaser()` withdraws. A teaser without a source is still refused as not-wired.

- **Placement:** on the playing deck's next bar line, the song splices into a passage rendered ahead (`web/teaser-render.ts`), which is quantized and lasts `beats` beats on that song's grid.
- **The passage:**
  - The song's own samples play for the 10 ms engage splice. That splice is equal-gain over identical samples, as in a slip loop.
  - A 30 ms equal-power crossfade, baked into the passage, brings in the next song from the downbeat at or after the source section.
  - The next song plays at native speed, level-matched so it is never louder than the playing song over that span, capped at `gainDb`, and never boosted.
- **The return:** an equal-power splice back into the playing song at the shadow position (`startNative + exitAt - at`). That is exactly where the song would have been without the teaser. Node tests check the exit node starts at that frame, which is 0 frames off.
- **The path:** it reuses the S22 slip-loop machinery (`RecordedSource.scheduleLoop` / `cancelLoop`), so the rollback, readiness and handover floor apply. The DJ plans any handover at least 2 s after the teaser's exit splice.
- **Refused (with nothing changed) when:**
  - the other deck plays;
  - a handover is preparing, scheduled or audible (an unknown handover state counts as busy);
  - a manual jump, cue, loop, roll or nudge owns the deck;
  - either grid is not measured;
  - the tempi differ by more than 2%;
  - both keys are known and `harmonicCompatibility` is below 0.85;
  - either span is silent;
  - the song ends too soon;
  - the next song was not decoded for this exact pair.

### Records and replay

Every acting tick is recorded as `em.autonomous-performer.v1`. The record holds the inputs that changed state or called the DJ, the performer's decisions, and the gate's own `em.perform-intents.v1` journal (context and executor answer for every request and cancel). `replayPerformerRecord(record)` feeds the inputs to a fresh performer with the same seed and switches. It answers each gate call from the journal, and the replayed record must equal the original. The only randomness is the seeded echo-or-reverb choice (`intentDraw(seed, song)`). The Studio uses seed 1.

## Defaults and caps

These are conservative and far below the S22 caps (gap floor 4 s, 4 of a kind per window, 64 per set).

| Limit | Performer | S22 default policy | S22 hard cap |
| --- | --- | --- | --- |
| Minimum gap between gestures | 16 s | 8 s | at least 4 s |
| Per kind per window | 1 per 120 s | 1-2 per 60 s | at most 4 |
| Per set | 12 | 24 | at most 64 |
| Sweetening | at most 1 per song (transition window) | - | - |
| Teaser | at most 1 per 4 songs, never on the opening song or in the last 16 bars | off | - |

Other rules:

- The performer requests nothing while another of its intents is still pending.
- It requests nothing while a rack slot is leased by you or a manual deck move exists.
- It requests nothing during an audible handover (two decks) or without a measured grid and a plan for the playing song.
- It tries each bar line once.
- Inputs and decisions are capped at 2048 each, and the gate journal at 512. A truncated record replays only its kept tail.

## Studio

The booth settings card gets an "Autonomous performance" row. It is wiring only, in the shared settings UI, so the **phone settings page shows the same row** (owner decision below). The set page gets a read-only status line, `#set-autonomous-status`, under the Auto status. It shows the switch state, the gestures prepared this set and the last decision.

## Unchanged

- No hard cuts: every new junction is an equal-gain splice over identical samples, a baked equal-power crossfade or an equal-power splice.
- WSOLA stays 0.85-1.15 and the -1 dBTP ceiling is unchanged. The limiter stays in the path for every effect.
- `scripts/phone-relay.ts` and `web/phone-protocol.ts` are not edited. Relay auth and the phone allowlist are unchanged.
- Pair search stays off by default.
- With the setting off, live DJ output is unchanged. No performer is created, no gate call is made and no player state changes. The browser check renders off and no-performer bit-identically, and the Node tests show no prepared moves or effects.

## Evidence (Windows 11 only)

- `tests/autonomous-performer.test.ts`, pure performer against a fake rack behind the real gate:
  - off by default means zero calls;
  - each gesture lands on the right bar from fixture structure;
  - plan derivation;
  - caps and spacing over 10 songs (teasers on songs 2 and 6, and the set cap refuses the 13th gesture);
  - Hold, FX off, setting off and Auto off withdraw pending intents and request nothing;
  - manual ownership and teaser gate refusals;
  - FX off respected;
  - seed determinism and exact replay, including withdrawals;
  - settings round trip and stamping.
- `tests/teaser.test.ts`, the real player, DJ and RecordedSource against the Web Audio call recorder:
  - the passage renderer;
  - a teaser on the next bar, 2 beats long, exit node on the shadow at 0 frames, cancel before engage, too-late after engage, and the song plays on the shadow afterwards;
  - refusals for not warmed, a manual loop, a scheduled handover, an audible handover and tempo more than 2% apart;
  - a teaser through the DJ and gate pushes a later Next to at least 2 s after its end;
  - with the setting off the performer adds nothing to the player.
- `tests/perform-intents.test.ts` is updated: the S24 users of the gate are allowed, and the teaser shape takes the optional source fields.
- `scripts/autonomous-browser-check.ts` (Chromium, OfflineAudioContext, the real PlayerMaster with the true-peak worklet and rack; part of `check:browser`):
  - the performer drives a hot deck over three fixture songs (riser, echo and impact prepared, one riser refused by the rate cap);
  - the master stays at or below -1 dBTP (0.05 dB analyzer tolerance);
  - three renders are bit-identical;
  - with the setting off, zero gate calls, and the render is bit-identical to one with no performer.
  - Teasers are not rendered there: they need the full SmallPlayer, which an offline context cannot run.

## Limits and later work

- **Learning is not wired.** The performer does not read the priors or ratings path, and no gesture is rated. Later work.
- **Exploration is only the seeded echo-or-reverb choice.** There is no menu exploration.
- **Plan refresh.** The plan refreshes when the playing song or the queue head changes. Decoding the queue head keeps only that song in the warm cache, as `warmSetSong` does.
- **Section labels are heuristics.** A song without measured sections or drops gets only phrase-end sweetening at the engine's best exit.
- **Placement uses the same next-bar rule as the rack**, but the request runs on the Studio tick. If the tick lands in the last 100 ms before a bar, the rack places the effect one bar later. The journal records the actual frame.
- **Teasers play the next song at native speed** (tempo within 2%) with no key shift.
- **No UI for the per-kind switches.** Only code options exist.
- **NOT TESTED:**
  - listening, whether any gesture sounds musical, and physical output;
  - a live AudioContext under load;
  - the Studio control and status line driven in a browser;
  - the phone settings row;
  - a real phone;
  - Safari, Firefox, macOS and Linux.

## Owner decisions

1. The settings card is shared, so the phone shows and can change the "Autonomous performance" row. Keep it there, or hide it on the phone?
2. The defaults (1 sweetening per song, 1 teaser per 4 songs, 16 s gap, 12 per set, teaser at most -6 dB and 2 beats) are engineering guesses. They need tuning at a stable listening point.
3. Should teasers stay on by default once the setting is on, or be a separate opt-in?
