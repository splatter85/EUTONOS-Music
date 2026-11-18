# EUTONOS Music

**First make a simple standalone music system work. Then connect Mission Control.**

**Status (2026-11-18, local source):** EMF-S19 (transitions), EMF-S20 (decks, analysis cache and live pre-check), and EMF-S21 (transition planner) engine increments 1-3 are in local main at `9140b66` for engineering scope. EMF-S21 increments 4-5 (bar-analysis extensions and offline replay) are independently reviewed and Windows-tested on isolated branch `work/chatgpt-inc4-5` at `55576f6`, **not integrated into main**. S17 phone streaming, S18 set mode, S14/S15 transitions, and EMS-S01/EMF-S16 rated export/intake remain integrated for their engineering scope. The first S11 increment supplies the local library and exact recipe replay; [EUTONOS Studio](docs/STUDIO_APP.md) uses it for pattern save/restore, while legacy DJ and sampler pages remain unwired. The [EMF-S21 coordinator review](docs/reviews/EMF_S21_INC4_5_COORDINATOR_REVIEW_20261118.md) records two independently assigned, unfixed defects. See [Current Tasks](docs/CURRENT_TASKS.md) for source-pinned status. Formal EMF-S10 owner listening and EMF-S12 Mission Control integration remain separate; the standalone MVP is not accepted.

**Physical output and human listening are NOT TESTED** for these new transition changes. The latest engineering gates ran on Windows (Node v26.13.0, Chromium 151.0.7922.34); macOS/Linux and a real phone were not run. The project requires Node 24 or newer. The owner-local real-FL pack is never published. The next source-integration decision concerns reviewed EMF-S21 increments 4-5 and two planned defect fixes; formal EMF-S10 listening remains separate. [Current evidence](docs/CURRENT_TASKS.md).

**Platforms:** Windows, macOS and Linux. Windows leads the first FL Studio/MCP qualification; the shared core and pack format stay portable. There is no automatic CI: run `npm run check` and `npm run check:browser` on each OS you can reach and report which OSes actually ran. The last three-platform results are in the [S04 handoff](docs/handoffs/EMF-S04-HANDOFF.md). Physical output, other browsers and FL adapter compatibility require separate platform-specific verification.

## Run the player

Install **Node.js 24.x** (including npm), then run from a checkout on any target OS:

```sh
npm ci --ignore-scripts
npm run check
npm run demo
```

Open **http://127.0.0.1:4173/**. Press **Play**, then **Next Song** before A reaches eight seconds. B enters at 8 seconds, the four-second overlap finishes at 12 seconds, and B ends at about 24 seconds. Queue A or B before Play to choose explicitly. Pause freezes the timeline; Cancel next restores A before the handoff starts; Stop cancels audio and retains unstarted queue entries. State/genre requests select only supported material, and Hold freezes those targets. Playback starts only after an explicit Play. Hidden tabs pause until an explicit Resume. Set **Handoff** to **Procedural bridge** before Next Song to get A → bridge → B instead: the bridge enters at 8 seconds with percussion while A fades, B enters at 16 seconds, and the bridge's last percussion fades out by 18 seconds.

`check` compiles TypeScript, runs Node tests, checks deterministic fixture regeneration, and validates all six committed WAV files. `demo` starts a small loopback-only development server. No runtime npm package, DAW, model or paid service is needed. TypeScript and Playwright are development dependencies.

The demo's **Offline checks** page renders and measures the transition without speaker output. For automated browser verification, run `npx playwright install chromium` once, then `npm run check:browser`. See the [S03 controls, selection and limits](docs/S03_DJ.md).

**EUTONOS Studio** at **http://127.0.0.1:4173/studio.html** puts it all on one page with three tabs: **Produce** (pattern sampler and the optional local AI generator), **DJ Booth** (two decks, mix and energy controls) and **Library** (saved patterns, generated takes, pack tracks). [Studio guide](docs/STUDIO_APP.md).

The linked **Sampler & palettes** page at **http://127.0.0.1:4173/procedural.html** plays either S01 original or S06 imported mock samples. Select a palette, seed and arrangement, then press **Play variation**. Stop before changing the palette or variation. Use the same seed and arrangement to compare both palettes. [S07 demo guide and limits](docs/S07_APP.md).

On a Windows PC with FL Studio (closed), `npm run fl:produce` renders and imports the owner-local real-FL pack; then open **http://127.0.0.1:4173/?pack=fl** or choose it in the DJ's **Pack** selector. `npm run check:fl` checks it. [S09 guide](docs/S09_FL_IMPORT.md).

**Phone streaming (S17, engineering in main; real phone/listening NOT TESTED):** with `npm run demo` running, start `npm run phone` in a second terminal, switch on **Stream to phone** on the DJ page, run `tailscale serve --bg 4180` yourself and open `https://<pc-name>.<tailnet>.ts.net/` on the phone. The design sends a delayed lossy copy of the PC output; real-phone behavior and delay are unverified. [S17 guide](docs/S17_PHONE_LISTENING.md).

See [the v0 format, APIs and setup guide](docs/S01_FOUNDATION.md), [fixture provenance](fixtures/s01/PROVENANCE.md), and [the fixture manifest](fixtures/s01/manifest.json). `npm run fixtures:generate` deliberately rebuilds the authored fixture pack; `npm run fixtures:check` verifies it without rewriting files.

## Three layers

1. **MCP agent production interface:** Codex and Claude share a unified EUTONOS Music MCP server that routes to the best *verified* FL scripting, Piano roll, Windows UI and export helpers. They can compose, edit, arrange, mix and render within actual installed capabilities. A simple visual/VB.NET UI is optional, not the automation foundation.
2. **Procedural generator:** uses those FL-exported sounds and authored musical rules to create developing, coherent variations. Playback does not require FL Studio or an agent to remain open.
3. **DJ:** receives requests for state, genre or next song, chooses eligible recorded/procedural material and schedules a smooth, musically sensible transition.

A **tiny standalone app** exposes requests to the DJ. The current demo provides Play/Pause, Volume/Mute, State, Genre, Next Song, Hold, a cancellable manual queue and a choice between the fixed four-second A→B crossfade and the S05 procedural bridge. Adjustable transition length belongs to the later app scope. The DJ decides the next audible change.

**MVP demonstration:** Codex or Claude uses MCP to make a real editable FL sound/loop → procedural generator plays variations → DJ transitions from recorded A through procedural music into different recorded B under test-app control. **Only after that works and has been heard** should Mission Control send requests to the same DJ interface.

## Read next

- [First playable / MVP acceptance](docs/FIRST_PLAYABLE.md)
- [Current Tasks](docs/CURRENT_TASKS.md)
- [EMF campaign](docs/campaigns/EMF_INITIAL_INFRASTRUCTURE.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Executable S01 foundation](docs/S01_FOUNDATION.md)
- [S03 deterministic DJ and controls](docs/S03_DJ.md)
- [S04 procedural sampler and audition](docs/S04_PROCEDURAL.md)
- [S05 recording → procedural → recording handoff](docs/S05_HYBRID.md)
- [S06 producer import and palette contract](docs/S06_IMPORT.md)
- [S07 integrated demo](docs/S07_APP.md)
- [EUTONOS Studio](docs/STUDIO_APP.md)
- [S17 phone listening](docs/S17_PHONE_LISTENING.md)
- [S18 set mode](docs/S18_SET_MODE.md)
- [S19 transitions](docs/S19_TRANSITIONS.md)
- [S09 real FL import](docs/S09_FL_IMPORT.md)
- [S11 library and recipe studies](docs/S11_LIBRARY.md)
- [S02 Web Audio player](docs/S02_PLAYER.md)
- [S08 FL Studio authoring MCP](docs/S08_FL_AUTHORING.md)
- [Unified FL Studio MCP + operating guide](docs/FL_AGENT_CONTROL.md)
- [FL Studio control research](docs/FL_STUDIO_INTEGRATION.md)
- [Production guidebook](docs/guides/README.md)
- [Documentation index](docs/README.md)

Broader genres, arbitrary tempo/key mixing, neural vocals, advanced DAW automation, three-day variety and future products remain possible **after this basic system earns them**. The older [40-question review](docs/reviews/MISSION_CONTROL_FIRST_REVIEW.md) is historical; its earlier Mission-Control-first sequence is superseded.

No proprietary FL content, unauthorized samples, model weights or credentials are shipped.
