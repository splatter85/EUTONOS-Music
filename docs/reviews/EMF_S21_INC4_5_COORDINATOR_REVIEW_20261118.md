# EMF-S21 (engine increments 4 and 5) — coordinator review

Date: 2026-11-18 (America/Chicago)
Review source: `work/chatgpt-inc4-5` at `55576f68b4921b6f3303375d7ae17cb2d49779e9`
Integration target observed: local `main` at `9140b666ee2f84f025005554c3e8ba0a17147759`

**Disposition: KEEP for the bounded Windows engineering changes, with two known production defects assigned for separate correction.** This is source-and-test review, not merge approval for audio quality, human acceptance, or public deployment. The reviewed increments remain isolated until coordinator integration. The EMF campaign remains IN_PROGRESS.

## Source review and evidence

The review inspected the five isolated commits, `AGENTS.md`, the detailed [implementation handoff](../handoffs/CHATGPT-INC4-5-REPORT.md), the current stage owners, relevant analysis/dossier/replay/model code, the pair-search and replay tests, and the two failing TODO tests and production sites. No changes to frozen evaluator thresholds, 15% WSOLA bounds, automatic no-cut rule, phone relay/auth, or persistent server were found in the reviewed diff.

- **Increment 4:** `mix-bars@1` adds original-channel, bounded bar measurements and edge/phase/rival evidence through optional validated dossier fields; `engine-model@2` consumes only evidence present at selected positions. The old dossier shape parses, old evidence is not silently promoted, and the existing `mix-structure@1` sections remain. High-sample-rate or partial windows can leave physical-edge evidence absent.
- **Increment 5:** the offline replay CLI verifies song identity and PCM bytes, reconstructs the selected recipe/cues through production planning/rendering/evaluation, and compares recorded verdicts and measurement fields without manufacturing historical baselines. Seven synthetic golden rows reproduced unchanged. The report derives per-arm rating rates only when completed handover records provide the denominator.
- **Test-only additions:** both existing defects are captured as explicit TODO regressions. A TODO failure is not an implemented fix, and a green command with TODO failures is not zero product debt.
- **Documentation:** corrections distinguish historical transition behavior from current 15%/no-cut/optional-search behavior. The earlier S21 header and campaign table were stale relative to the observed local Git ancestry.

Independent Windows verification: `npm.cmd run build` exited 0; `node --test dist/tests/analysis-extensions.test.js dist/tests/transitions-replay.test.js dist/tests/dj-settings-relay.test.js dist/tests/dj-sources.test.js` exited 0 with the two documented TODOs and no unmarked failures; `node dist/scripts/transitions-replay.js --golden` returned seven `unchanged` rows, exit 0. The worker handoff documents the complete 784-test result (782 pass, two TODO, zero failures) and all 13 Chromium scripts passing on the same implementation source.

This review found **no additional blocking defect within the inspected source scope**. These checks do not claim arbitrary-song quality, full historical browser playback reconstruction, macOS/Linux verification, or audible acceptance. The replay-only `replayExitFrame` field is used by the Node adapter; future general-purpose callers should not treat it as an ordinary automatic candidate override.

## Native defect assignments

The EUTONOS managed board CLI added the following two **planned, unstarted** Quick items to `docs/WORK_ITEMS.md` on the isolated branch and verified their resulting records:

| Work ID | Assigned lane | Pickup and completion evidence |
| --- | --- | --- |
| `quick-music-settings-sync-20261118` | Settings persistence; separate worktree and one writer for `web/dj-settings-store.ts` | Reproduce `tests/dj-settings-relay.test.ts` TODO; newer remote `updatedAt` must beat older pending local state without POST, while newer local changes remain retryable; remove TODO only after red-to-green proof; run focused Node and Chromium settings gates |
| `quick-music-dislike-dedup-20261118` | Song-source ratings/identity; separate worktree and one writer for `scripts/dj-sources.ts` | Reproduce `tests/dj-sources.test.ts` TODO; a folder-disliked hash must not return as playable through Studio; preserve Studio rating round-trip, Undo, deduplication and queue handling; remove TODO only after red-to-green proof; run focused Node and Chromium source gates |

These are recorded assignments, **not dispatched agent sessions or implemented fixes**. Neither authorizes edits to the phone relay, token handling, servers, other repositories or frozen transition policy. Assigning both as disjoint follow-ups does not change the owner-selected EMF stage order.

The managed board was submitted through a separately enrolled worktree-scoped host because the owner's existing host is bound to the dirty main checkout; it returned `outcome=complete` and exact records for both Quick IDs. No board fence was edited manually. Main's pre-existing `docs/WORK_ITEMS.md` modification was preserved. **Before later main integration, reconcile the board additions with that dirty main board through the managed CLI; do not overwrite its unrelated changes with a stale whole-file replacement.**

## Reconciled status and next step

Observed local-main ancestry supports **EMF-S19** at `5c4b674`, **EMF-S20** at `ed616e1`, **EMF-S21** Part A at `982e6f8`, Part B at `e54f3a2`, structure at `47b656d`, dossier/background scheduler at `b445f0a`, layered-entry/no-cut policy at `648b9a7`, and pair-search increment 3 at `2d30bd3`. Booth settings and sources are also merged before main `9140b66`. **Increments 4 and 5 at `55576f6` are tested but are not in main.** Historical dated handoffs remain unchanged; current status headings and queue pointers have been reconciled without renumbering stages.

The campaign records an informal owner statement that playback is working, while also stating that formal S10 listening has no scored, physical-device record. No formal S10 completion or full MVP/audio-quality acceptance is asserted here.

**Next step:** coordinator integrates the reviewed inc4/5 commits and these doc/board updates into the intended local target after resolving its existing board modification. Then the two planned defect lanes can be dispatched independently. Owner-song listening, a real phone, physical output, macOS and Linux remain **NOT TESTED**; push, merge and deployment were not performed by this review.
