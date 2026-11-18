# EMF-S21 (engine increments 4 and 5) — bounded engineering report

Date: 2026-11-18 (America/Chicago)

**Completed on the isolated branch. All four required Windows verification commands exited 0. Two demonstrated existing defects remain explicit TODO tests, as required by Task C.**

## Branch and delivery boundary

- Branch: `work/chatgpt-inc4-5`.
- Base: local `main` at `9140b666ee2f84f025005554c3e8ba0a17147759`.
- Final implementation and documentation revision under test: `c0518b4df4569b3bebec04d72f07cef59690f2c1`. The final report is a separate documentation-only commit; the delivery message records that branch-tip SHA.
- Worktree: `C:\Users\splat\source\repos\eutonos-music-chatgpt-inc4-5`.
- All implementation, commits and verification ran through Desktop Commander on Windows. Three native Astra High agents assisted implementation, test discovery, independent review and handoff review.
- No remote operation, push, merge, application deployment or Music Studio repository change. The owner's main checkout was not used for development.
- No managed board, RAM, NAV, `eutonos.*.json`, Current Tasks, campaign-status or stage-order mapping edits. No phone relay/authentication, relay-token or server-startup code changes.

| Task | Commit | Change |
| --- | --- | --- |
| C | `230623d3700d538676cfa2c256318ec7e446c06b` | Test gaps and two explicit TODO regressions |
| A | `a5a2a16eb147e3864edacc89cf0d1c0a74c1a922` | Optional measured bar and song-edge evidence |
| B | `3dfc2e2eba7c7079589268ff3010e66ba7bc12e1` | Selected-plan replay, synthetic goldens and report dimensions |
| D | `c0518b4df4569b3bebec04d72f07cef59690f2c1` | Mechanical documentation reconciliation |

## Task A — engine increment 4

Added pure measurement helpers for K-weighted ungated per-bar loudness, LR4 20–160 Hz low-band energy share, attack/kick counts, drum-less classification, physical song edges and four-way bar-phase evidence. Original-channel powers are summed for loudness and filtering, so opposite-polarity stereo does not cancel into false silence. The section detector remains `mix-structure@1`.

New `em.song-dossier.v1` records may carry optional `analysisExtensions` with version `mix-bars@1`. The extension stores measured bar intervals, song edges, a phase anchor/support distribution and supported half-/double-time and 2:3/3:2 tempo rivals. Rival support is measured beat-grid coverage, not a probability. Bar records are capped at 256; `measuredBars` preserves the pre-cap count. Only retained intervals support the paired bar-level terms. The existing 96 KiB dossier cap remains enforced.

Old stored dossier shapes still parse. Currentness uses `song-dossier@1+mix-analysis-v6+mix-structure@1+mix-bars@1`, so old analyses can be identified as stale without rewriting old records. Worker-result validation and native/window coordinate conversion include the new optional fields.

The `engine-model@2` stage-1 score adds six optional terms: `barLoudness`, `barLowClash`, `barDrumOverlap`, `songEdges`, `barPhaseAmbiguity` and `tempoRivalAmbiguity`. The paired bar terms use measurements immediately before A's exit and at B's actual entry; edge evidence is independent, and the phase/rival terms describe the measured reference grid. Missing intervals and unspecified entries do not acquire invented values. Existing section terms retain their weights; old dossiers keep their numerical scoring behavior. Direct lead evidence, local chroma and learned prior remain absent.

Pair search stays off by default. WSOLA limits remain 0.85–1.15, the true-peak ceiling is unchanged, and the last automatic rung remains the shortest safe layered entry, never a hard cut.

Evidence: the A-focused analysis/dossier/cache/pair-search/structure run passed 51/51. The final new-module run passed 4/4, including hand-computed loudness/low-band expectations, stereo behavior, physical-edge coverage, a synthetic known break within one bar, bounded records, old-record parsing and round-trip serialization of controlled synthetic simple-ratio candidates. Independent review confirmed the analysis behavior and both coordinate conversions.

Coverage limit: measurements require the bounded original-channel window. Gaps are not interpolated. At high sample rates the transfer cap can leave the physical tail unmeasured; its edge fields correctly remain `null`.

## Task B — engine increment 5

Added `scripts/transitions-replay.ts` and the `transitions:replay` npm script. Examples:

```sh
npm run transitions:replay -- --golden
npm run transitions:replay -- --journal FILE --pack DIRECTORY
npm run transitions:report -- --journal FILE
```

Replay accepts JSONL bare plans, legacy feedback rows or explicit `em.transition-handover.v1` wrappers. The wrapper distinguishes attempted `precheck` rows from completed `handover` rows and can capture original verdict/measurements, outgoing gain and analysis-window start. Limits are 8 MiB, 8,192 entries and 32 KiB per row. Matching song IDs, SHA-256 values and PCM16 dimensions are checked before analysis. Missing or changed songs produce per-entry `not replayable` results.

The Node adapter re-plans the selected recipe/cues through the production chooser, prepares real WSOLA/native/loop PCM through production renderers and runs the production offline pre-check. It has no audio device or playback server. A narrow explicit replay option preserves an exact witnessed exit cue, a recorded non-midpoint meeting tempo and an actual manual recipe that automatic policy would not select. Normal search retains its original policy membership and midpoint behavior; grid, stretch and evaluator guards remain in force.

The output identifies each original plan ID and changed verdict/measurement field. Only historically recorded fields are compared; new evaluator fields without a historical value are not called changes. Exit 0 means completed without observed differences, including `no baseline` entries. Exit 2 means recorded differences. Exit 1 means invalid input or at least one unreplayable entry and takes precedence over exit 2. Inspect the per-entry outcome before treating exit 0 as reproducibility evidence.

Seven committed golden rows contain static original verdicts and measurements from synthetic audio across all five tempo-gap bands. The fixture generator creates deterministic 90, 118, 120 and 128 BPM PCM with known structural regions, near/far key metadata, a 3:2 trap and hot transients. It does not calculate expected results at test time. No real songs, owner journal or private audio were read or committed. All seven entries replayed unchanged: FAIL, WARN, FAIL, PASS, PASS, FAIL, FAIL. These are prechecks and do not inflate completed-handover counts.

The rating report adds recorded ladder rung and engine confidence badge. Per-arm rating rates use distinct rated completed plan IDs divided by distinct completed plan IDs, with separate total handover counts. Only the latest rating per plan counts. Missing exposure data, malformed journal rows or unreadable feedback suppress the rate. Numeric confidence is not fabricated from a badge.

Review found and corrected two replay reconstruction errors before freezing source: a valid manual brake was rejected by automatic policy, and a recorded meeting tempo was overwritten with the midpoint. Dedicated tests and an independent production-chooser probe now reproduce both. The seed-9 128→118 meeting case preserves 123.6062439424487 BPM. Its evaluator FAIL and the manual 90→118 brake's WARN are actual evaluation results, not reconstruction failures.

Limits: replay checks a recorded selection, not the original queue/search history or prior rendered outgoing playback. Native outgoing PCM is used. If gain/window capture is absent, unity gain and merged song analysis are explicitly assumed. Bare plans have no baseline; legacy feedback supplies verdicts only. Native WAV and recorded playback sample rates must match; browser resampling is not reconstructed. Analysis or planner changes that remove the recorded choice can make an entry not replayable.

## Task C — test gaps and confirmed existing defects

Added tests for duplicate hashes across sources, dislike persistence, empty/unavailable folders, empty style allow-lists, the exact settings file-size boundary, competing `updatedAt` values, exact stretch limits, exhausted layered-entry variants and synthetic 122→110 true-peak refusal.

The focused run passed 10 tests with 2 explicit TODO regressions, zero unmarked failures and zero skips. In the synthetic 122→110 hot-source case, all four shortest layered-entry styles fail the frozen −1 dBTP ceiling. Exhausting those variants returns unavailable and does not cut.

Two pre-existing product defects were demonstrated, retained as TODO tests with explanatory comments, and intentionally not fixed:

1. **An older dirty browser settings cache overwrites newer relay state.** `tests/dj-settings-relay.test.ts` expects the newer remote `updatedAt` to win without POST. Actual behavior is GET followed by POST because `web/dj-settings-store.ts` prioritizes any dirty local state.
2. **A folder-disliked hash re-enters through Studio.** `tests/dj-sources.test.ts` expects a disliked hash to remain excluded when later offered as loved/liked by Studio. `scripts/dj-sources.ts` ignores that local override for a Studio take. The reverse Studio-dislike-to-folder persistence case passes.

Task C authorized tests only. These defects need separately authorized implementation work; this branch does not change their production behavior.

## Task D — documentation consistency

Mechanical changes are confined to `docs/S18_SET_MODE.md`, `docs/S21_TRANSITION_PLANNER.md` and `docs/TRANSITION_ENGINE_DESIGN.md`. They distinguish historical 8%/cut policies from current policy; correct the eight-folder limit, source-path description and exact report bucket; explain additive analysis/replay fields and evidence limits; and acknowledge the two demonstrated existing behavior defects.

The meet band ends at 1.15² − 1 = 32.25%. The dual-ramp physical reach is 1.15 / 0.85 − 1 ≈ 35.3%. Those distinct quantities are now stated accurately. Campaign status and the stage-order mapping were preserved.

The final extracted-reference audit covers 103 Markdown files, 924 relative links/anchors and 554 stage mentions against 41 defined slice IDs: zero broken links/anchors, path-case errors or unknown stage IDs. It includes this report.

Coordinator decision: status snapshots in README, the top of the transition-planner guide, Current Tasks and campaign checkpoints disagree about delivered/integrated stages. Reconcile them during coordinator integration; this task explicitly prohibited rewriting status or the stage map. No owner decision is required to review this branch.

## Verification

Environment: Windows, Node `v26.13.0`, npm `11.20.0`; installed Playwright Chromium. Dependencies were installed from local cache using `npm.cmd ci --ignore-scripts --offline --no-audit --no-fund` (five packages, exit 0). No app was deployed or persistent host started.

PowerShell uses `npm.cmd` to invoke the same npm commands requested by the handoff. Full output is retained under the ignored worktree directory `local/chatgpt-inc4-5/` in `npm-build.log`, `npm-test.log`, `npm-check.log` and `npm-check-browser.log`. The browser command used its temporary test harnesses; no persistent application host was launched.

| Required command | Exit | Actual result | Elapsed |
| --- | --- | --- | --- |
| `npm.cmd run build` | 0 | `tsc -p tsconfig.json` completed without diagnostics | 4.964 s |
| `npm.cmd test` | 0 | 784 tests: 782 pass, 2 TODO, 0 fail, 0 cancelled, 0 skipped; runner 52130.2472 ms | 57.243 s |
| `npm.cmd run check` | 0 | 784 tests: 782 pass, 2 TODO, 0 fail/skip; runner 53947.0589 ms; 7 deterministic fixture files verified, pack validation and library demo completed | 71.663 s |
| `npm.cmd run check:browser` | 0 | All 13 chained browser scripts completed in Chromium 151.0.7922.34, including dossier persistence, live pair search, settings and sources | 374.007 s |

Additional focused evidence:

```sh
node --test dist/tests/analysis-extensions.test.js dist/tests/song-dossier.test.js dist/tests/set-analysis-cache.test.js dist/tests/pair-search.test.js dist/tests/s21-structure.test.js
node --test dist/tests/analysis-extensions.test.js
node --test dist/tests/transitions-replay.test.js
node dist/scripts/transitions-replay.js --golden
node --test --test-name-pattern='a Studio take and|a hash disliked|an empty directory|an empty stored style|exactly at the byte cap|updatedAt wins|15% stretch: WSOLA|the last rung exhausts|122 to 110 BPM' dist/tests/dj-sources.test.js dist/tests/dj-settings.test.js dist/tests/dj-settings-relay.test.js dist/tests/layered-entry.test.js dist/tests/mix-precheck.test.js
```

Results respectively: 51/51 pass (14.25 s process runtime); 4/4 pass (1169.6248 ms runner time); 7/7 pass (14.209 s); seven unchanged entries, exit 0 (5.54 s); and 12 tests / 10 pass / 2 TODO / 0 fail / 0 skip, exit 0 (1102.9664 ms runner time). Focused passing runs had no unexpected failures.

Development checks initially caught incomplete new types, a fixture metadata omission, a test assertion overload and new replay-test union narrowing. These were corrected before the final build. Task C was first run red to expose the two real bugs; a separate test-expectation mistake was corrected before the final focused run. No failed development run is represented as validation.

The independent replay probe used `node --input-type=module -` to construct actual chooser plans, rebuild them and evaluate PCM; exit 0. `git diff --check` passed. A full-base branch comparison showed no changes to the frozen policy/DSP limits, evaluator, default settings, phone/auth/server files or protected managed paths. Full-base and staged whitespace checks passed; the final report commit leaves the worktree clean. The reference audit command was `node local/chatgpt-inc4-5/audit-doc-links.mjs`.

## Not tested and next step

**Listening, physical audio output, a real phone (including its background playback), macOS and Linux are NOT TESTED.** Automated Chromium checks exercise browser behavior only; passing tests do not establish audio quality. Owner music and historical private journals were not exercised. No push, merge or integration was performed.

Suggested next step: the coordinator reviews these isolated commits and their evidence, then assigns the two TODO defects and reconciles status during the normal integration process. Keep listening and real-device validation as separate owner-run acceptance work.
