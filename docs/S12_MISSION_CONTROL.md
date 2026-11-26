# S12 - Mission Control connection to the existing DJ

The EMF campaign owns stage status. This implementation adds an explicit connection in the actual EUTONOS Mission Control Galaxy view. The companion change lives in the EUTONOS repository; changing Music alone does not update an installed dashboard.

## Use the connection

1. Start this checkout's local demo with `npm run demo`. The default address is `http://127.0.0.1:4173/`.
2. In a Mission Control runtime containing the companion adapter, open Galaxy and choose **Load galaxy map**, then **DJ**.
3. Enter that Music URL and choose **Connect DJ**. The default opens the standalone DJ; `/studio.html` opens Studio. A supported `pack` query selects existing S01, mock-FL or owner-local material.
4. Use the existing embedded player's controls for state, genre, Next, Hold, volume and transport. Connecting creates no AudioContext and starts no playback. Press Play inside the player when ready.
5. **Disconnect DJ**, **Close DJ**, leaving Galaxy, hiding Mission Control, or navigating away destroys the embedded page. Folder music remains stopped until an explicit folder-music gesture.

Use the same Music origin as other Music pages. Web Locks and browser storage are scoped to that origin; a different hostname or port is a different browser origin. This adapter is not a global audio arbiter for unrelated tabs, applications or older installed dashboard versions.

## Ownership and trust

The embedded page uses its existing `DeterministicDj`, `SmallPlayer`, Web Audio clock, request revisions, Hold and playback lock. The adapter does not implement another DJ, renderer, request queue, command bridge or audio stream. Every manual action runs through the same page event handlers as standalone use.

`web/mc-monitor.ts` supplies a small, read-only observation to the explicitly selected local parent. Its protocol is `eutonos.music.embed.v1`. Both sides bind the connection to a random per-frame session, the exact local origin and the actual frame window. Requested state, planned source and renderer state are separate fields. Renderer observations do not establish physical speaker output or listening quality.

The MC adapter accepts only HTTP loopback DJ/Studio URLs and known pack selectors. Only the map page's CSP permits these loopback child frames; scripts remain self-hosted and other dashboard pages/API replies keep their existing policy. No private assets, chat contents, activity signals, tokens or arbitrary server commands are added to this seam.

The existing folder player is paused and set to off before any DJ frame loads, retaining its last nonzero volume so one later speaker click can play it. The folder control is hidden while connected. Disconnect first removes the DJ frame, then restores the stopped folder control.

## Failure and recovery

An unavailable or unresponsive Music page is disconnected after a bounded 12-second observation gap. The dialog explains recovery; Close DJ returns to the other MC controls. There is no reconnect or autoplay loop. A user can start the Music server and connect again.

The browser remains the playback host. Closing the page stops playback; background/device-loss behavior follows the existing player. The connection does not start services, install code, control FL Studio, map activity to music, or change listener taste preferences.

## Verification

`npm run check:mc -- --mc-root PATH_TO_EUTONOS_SOURCE` loads the actual MC HTML/JS/CSS and the actual Music page on ephemeral loopback ports in a new Chromium profile. Only MC data/API responses are synthetic; no installed dashboard, live conversations, settings or owner audio are read.

The check covers folder handoff, initially stopped connection, state/Hold/genre refusal/Play/Next, one Music context and origin lock, untrusted observation rejection, disconnect/reconnect, narrow layout, view changes and server failure. It hashes the MC assets it serves and writes its source pins and observations to ignored `artifacts/mc-browser/report.json`.

The companion EUTONOS tests exercise the packaged static route and the real HTTP CSP through its isolated test runner. This is source integration evidence, separate from installing/restarting and qualifying the owner's live dashboard. Physical listening and other unrun host/device checks remain explicit in the S12 handoff.
