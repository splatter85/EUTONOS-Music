# EMF17 — final assembled implementation review, 2026-11-26

**Reviewer:** ChatGPT / GPT-6 Astra Pro, coordinator self-review. No independent reviewer is claimed.

**Disposition:** **KEEP after corrections for the declared implemented scope; DEFER optional production jobs/activity mapping and unperformed qualification.**

**Music base:** `8eb0bb4ca6aea79321282d9d3c36737c6f676939`; implementation `53f36a8e54c7a5079bf02cd5c480ec90860f6cc3`; corrected source `97e57be23a8c3f3d2f953e03d71384c8a729a0bc`.

**EUTONOS base:** `ceb0a41f63f9ac24fbc532ac8974eee82d0e7d28`; implementation `e4c9473aba7d0a93545eb82c64e4624601d49603`; corrected source `c5e0c68f661be446a2be0177d03544e80d06ddbe`.

**Delivery:** both final source commits are verified in local main; no remote push or runtime deployment.

## Scope and criteria

Review the assembled implementation required by EMF17: recorded/procedural DJ, library/history/graph, actual MC and agent controls, existing FL/import boundary, eligibility and recovery. Compare requested, planned and renderer evidence; check that persistence or integration does not acquire another audio clock/controller. Use existing original fixtures and bounded tests. Optional production jobs are not implemented and remain explicitly deferred. Wider parent musical/operational acceptance remains outside this source review.

S21 increments 6–8, S24 and S23 were already integrated at the inspected base. Both older assigned defects were fixed at `d8b681b`. Stale campaign/queue statements were reconciled with ancestry instead of reimplementing the work.

## Findings and decisions

| Decision | Finding / inspected boundary | Resolution and evidence |
| --- | --- | --- |
| CHANGE → corrected | `browserCandidates(platform, env)` used host-native path joining/delimiter even when selecting a different target platform. Linux exposed the Windows candidate failure. | Explicit `win32.join` and POSIX path splitting/joining; target paths asserted. Focused **44/44** and full Windows/Linux **953/953** pass. |
| CHANGE → corrected | Folder validation test unconditionally uppercased a real path, assuming a case-insensitive filesystem. | Preserve alias assertions on the supported case-insensitive target branch; Linux asserts missing uppercase refusal and distinct case-sensitive folder identities. Production validation was not weakened. Mac remains unrun. |
| CHANGE → corrected | MC paused folder music but retained a nonzero active volume, so the first later speaker click muted it rather than resuming. | Added actual MC browser regression; it first timed out after one click, then passed after handoff set volume off while retaining last nonzero volume. Reconnect remains stopped and one Music context/lock is observed. |
| KEEP | `src/library.ts`, adapters and `web/page-library.ts`: exact identities, bounded CAS/history, corrupt/future storage preservation, stopped restore. | v1 read without mutation; successful requested writes use v2; recording vs recipe evidence stays distinct. Restore creates no AudioContext. Storage errors do not command transport. New focused tests **19/19**, page browser **5 groups**. |
| KEEP | Existing controller/player, recipe/breadth and transition paths. | New code observes actual voices rather than inventing starts from requests. Pause/resume retains identity; recipe study bridge refusal and recipe-only recency remain. Existing transition/native/browser suite passes at the initial implementation; final core passes after portable corrections. |
| KEEP | `web/mc-monitor.ts` and actual `mc_music_engine.js` / Galaxy / static routes / CSP. | Existing page controls remain the sole manual request path; exact frame/origin/session checks; bounded loopback URLs/status; stopped connect, teardown/watchdog, folder handoff and navigation isolation. Five actual-asset groups plus three real-HTTP tests pass. |
| KEEP with historical host limits | Existing `src/authoring/` broker, S06 importer and S09 producer boundary. | Broker lease/revision/idempotence and unknown-outcome reconciliation remain separate from playback; importer validates data/rights/hash/PCM rather than trusting producer identity. Existing authoring/importer/failure tests are part of both full core passes. No real FL command ran now; historical S08/S09 receipts are not renewed. |
| DEFER | Optional production jobs, automatic activity mapping and broader FL control. | No new job executor, provider or MC activity-derived musical authority added. Existing mocked broker/import tests do not close the complete production-job isolation criterion. |
| DEFER to EMF18/19 | Real device/listening/endurance, available Mac/Linux browser, live installed MC and release decision. | Linux browser dependency/download and offline Mac are explicit blockers. No owner acceptance, physical hearing or deployment inferred. |

One intermediate edit helper wrote CRLF into a file covered by an existing source-string assertion. Files were restored to the repository LF convention and the **29/29** Galaxy checks passed; final diff checks are clean. This process correction is retained to distinguish it from a shipped behavior defect.

## Architecture and recovery assessment

The MC dialog embeds the existing DJ rather than cloning its controller. Its observations are read-only and requested/planned/rendered states are separate. The iframe is removed before folder controls reappear; a later explicit gesture is required to play folder music. Same-origin Web Locks remain browser-origin scoped, so this does not arbitrate unrelated origins, older dashboard tabs or other applications.

Library writes are asynchronous and bounded, outside renderer scheduling. Exact replay requires the pack/hash/selection to still match. No auto-eviction of saved packs, destructive repair, fallback persistence store or guessed crash event was added. History can be incomplete after a crash or missed observation; those are documented limits.

Actual MC assets and real HTTP/static/CSP are covered, while synthetic MC APIs keep the test isolated from live conversations/settings. This is sufficient source integration evidence for S12, but a separate installation/runtime check is still required for the owner’s running dashboard.

## Verification and outcome

See [S13's exact gate matrix](../handoffs/EMF-S13-HANDOFF.md#verification-and-limits) and [retained qualification record](../evidence/emf-final-20261126/qualification.json). Material findings above were corrected and affected paths rechecked. No unresolved source defect was identified within this declared review scope. The review does not certify all latent defects, human taste, all operating systems or full-campaign release readiness.

**Next:** EMF18 qualification at the pinned source pair, with real browser hosts/device/listening evidence, then an explicit EMF19 owner decision. The campaign stays in progress.
