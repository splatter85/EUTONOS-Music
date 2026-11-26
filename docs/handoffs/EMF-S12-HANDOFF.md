# EMF-S12 — actual Mission Control integration handoff

**Campaign:** EMF / `campaign-emf-001`

**Slice:** EMF-S12 (display S23)

**Disposition:** COMPLETE for source integration, 2026-11-26; live installed-runtime/device qualification remains open

**Environment:** BOTH source repositories, built and browser-checked on Windows

**Music base/final:** `8eb0bb4ca6aea79321282d9d3c36737c6f676939` → `97e57be23a8c3f3d2f953e03d71384c8a729a0bc`

**EUTONOS base/final:** `ceb0a41f63f9ac24fbc532ac8974eee82d0e7d28` → `c5e0c68f661be446a2be0177d03544e80d06ddbe`

**Branches:** `work/emf-final-stages-20261126` and `work/music-engine-adapter-20261126`

**Integration:** both final source commits fast-forwarded into their respective local main branches; exact readback and preservation hashes verified

**Publication/runtime:** no public push, installation, deployment or restart

## Assignment and implementation

Connect actual Mission Control to the existing manual state/genre/Next/Hold/transport controls after the recorded S10 owner acceptance. The MC Galaxy view now exposes an explicit **DJ** connection dialog. It embeds the existing DJ or Studio at an HTTP loopback URL and starts stopped. Existing page event handlers retain request revision, eligibility, queue, Hold and audio ownership. `web/mc-monitor.ts` sends only bounded read-only requested/planned/renderer observations; no second command path or renderer was built.

Companion `mc_music_engine.js`, Galaxy wiring, HTML ordering, static allowlists and map-only CSP are in the actual EUTONOS repository. Exact frame, origin and random session binding reject unrelated observations. Known paths/pack queries are allowlisted. Disconnect, close, view change, hidden state or pagehide removes the frame. A monotonic 12-second observation watchdog fails locally with explicit retry. No background reconnect loop is present.

Folder music is set off before connection while retaining its last nonzero volume. A reproduced regression showed the old handoff required two clicks to resume folder audio; the final correction makes one explicit speaker click sufficient. Reconnecting still starts the DJ stopped. Same-origin Music locks remain; another hostname/port/application is outside that lock. [Use and boundaries](../S12_MISSION_CONTROL.md).

## Verification and limits

The final five-group actual-asset Chromium check passed at both final source revisions, with no page errors. It exercises the real MC HTML/JS/CSS and real Music page, while serving synthetic MC data/API responses. It covers state/Hold/genre refusal, Play/Next, one Music AudioContext/lock, forged observation refusal, lock release, one-click folder recovery, stopped reconnect, 390px layout, leaving Galaxy and an unavailable Music endpoint. The report records both Git HEADs and hashes served MC assets.

The isolated EUTONOS HTTP/static/CSP test file passed **3/3**; URL/status JS validation and existing music **12**, Galaxy **29**, drill **5** checks passed. The global Music checks and host limits are recorded in [S13](EMF-S13-HANDOFF.md#verification-and-limits). Screenshots of the narrow dialog/player were visually inspected.

The test used generated fixtures and isolated test homes/profiles. It did not open owner conversations, private songs or the installed dashboard. **Physical audio, listening, real phones and live installed-MC qualification were not tested.** This is real source integration, not evidence that a running installation has received the source.

## Decisions and recovery

KEEP: embed the existing small UI and observe it, preserving one controller/audio owner. DEFER: optional activity mapping and automatic producer jobs. No FL/agent operation or owner taste update belongs to this seam. On unavailable Music, start the chosen local demo and explicitly reconnect. On older installed MC, deliberately install/restart the companion source before testing; this assignment performed no such runtime action.

## Next handoff

**Exactly one next slice: EMF-S13 / EMF18**, CLOUD + PC. Use the pinned Music/EUTONOS source pair, available browser hosts and an actual output device. First run `npm run check:mc -- --mc-root PATH_TO_EUTONOS_SOURCE`; then record installed-runtime, device and listening results separately. EMF19 requires a later explicit owner release decision. No additional owner approval is needed to inspect this committed source; runtime adoption remains a distinct action.
