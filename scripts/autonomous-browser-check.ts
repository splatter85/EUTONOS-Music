/**
 * EMF-S24 Chromium gate: the autonomous performer's sweetening through the set player's master graph (web/player-master.ts,
 * the same class SmallPlayer builds in set mode) in OfflineAudioContext with the real true-peak AudioWorklet and rack.
 * The pure performer (web/autonomous-performer.ts) is driven bar by bar over fixture structure data (128 BPM, three
 * songs) behind the real S22 intent gate; each allowed intent is executed on the rack as the DJ owner at the bar line the
 * player would choose (an offline context cannot run SmallPlayer's realtime flow, so the deck is a buffer source through
 * the DeckMixer lifetime). Teasers need the full player and are covered by the Node tests, not rendered here.
 * Generated fixtures only. Engineering evidence; listening and physical output are NOT TESTED, and
 * Safari/Firefox/macOS/Linux behaviour is NOT TESTED by this script on Windows.
 * Run after build: node dist/scripts/autonomous-browser-check.js
 */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createServer, request as httpRequest} from 'node:http';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, type Browser} from 'playwright';
import {createDemoServer} from './serve.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = join(root, 'artifacts', 'autonomous-browser');
await mkdir(output, {recursive: true});
const report = {
  platform: process.platform, node: process.version,
  source: execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim(),
  dirty: execFileSync('git', ['status', '--porcelain'], {cwd: root, encoding: 'utf8'}).trim().length !== 0,
  browser: '', checks: [] as string[], metrics: {} as Record<string, unknown>,
  scope: 'PlayerMaster graph (deck + rack + limiter + output) with a buffer-source deck; performer + intent gate pure; not the full SmallPlayer/DJ; teasers not rendered',
  listening: 'NOT TESTED', physicalOutput: 'NOT TESTED', otherBrowsersAndOs: 'NOT TESTED', error: '',
};
const baseline = createDemoServer(root);
const server = createServer((req, res) => {
  if ((req.url ?? '').split('?')[0] !== '/autonomous-checks') { baseline.emit('request', req, res); return; }
  if (!/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(req.headers.host ?? '')) { res.writeHead(400); res.end(); return; }
  res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end('<!doctype html><meta charset="utf-8"><title>Autonomous checks</title><p>Autonomous performer checks</p>');
});
const head = (port: number, path: string) => new Promise<{status: number; type: string}>((resolve, reject) => {
  const r = httpRequest({host: '127.0.0.1', port, path, method: 'GET'}, res => {
    res.resume(); res.on('end', () => resolve({status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? '')}));
  });
  r.on('error', reject); r.end();
});

let browser: Browser | undefined;
try {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  for (const path of ['/dist/web/autonomous-performer.js', '/dist/web/perform-intents.js', '/dist/web/player-master.js', '/dist/web/true-peak-worklet.js']) {
    const served = await head(address.port, path);
    assert.equal(served.status, 200, `${path} must be servable by scripts/serve.ts`);
    assert.match(served.type, /^text\/javascript/);
  }
  report.checks.push('performer, intent gate, player master and worklet are served by the unchanged demo server as text/javascript');

  browser = await chromium.launch({headless: true});
  report.browser = browser.version();
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/autonomous-checks');
  const result = await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const {PlayerMaster} = await load('/dist/web/player-master.js') as typeof import('../web/player-master.js');
    const {AutonomousPerformer} = await load('/dist/web/autonomous-performer.js') as typeof import('../web/autonomous-performer.js');
    const {analyzeAudio} = await load('/dist/src/audio-analysis.js') as typeof import('../src/audio-analysis.js');
    type Gate = import('../web/perform-intents.js').IntentGate;
    type Action = import('../web/perform-intents.js').IntentAction;
    type Exec = import('../web/perform-intents.js').IntentExecution;
    type Ctx = import('../web/perform-intents.js').IntentContext;
    type Plan = import('../web/autonomous-performer.js').PerformerPlan;
    const rate = 48000, bpm = 128, barFrames = 4 * 60 / bpm * rate, barSeconds = 4 * 60 / bpm;
    const songBars = 12, songs = 3, seconds = Math.ceil(songs * songBars * barSeconds) + 2;
    const dbtp = (b: AudioBuffer): number => analyzeAudio({sample_rate: rate, channels: b.numberOfChannels, frames: b.length, format: 'float32',
      samples: Array.from({length: b.numberOfChannels}, (_, c) => Float64Array.from(b.getChannelData(c))), positive_rail: 1, negative_rail: -1}).true_peak.dbtp ?? -Infinity;
    const identical = (a: AudioBuffer, b: AudioBuffer): boolean => {
      if (a.length !== b.length) return false;
      for (let c = 0; c < 2; c++) { const x = a.getChannelData(c), y = b.getChannelData(c); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false; }
      return true;
    };
    const maxDiff = (a: AudioBuffer, b: AudioBuffer): number => {
      let m = 0;
      for (let c = 0; c < 2; c++) { const x = a.getChannelData(c), y = b.getChannelData(c); for (let i = 0; i < x.length; i++) m = Math.max(m, Math.abs(x[i]! - y[i]!)); }
      return m;
    };
    /** Fixture structure per song (song-relative seconds): a drop at 15 s, then a phrase end at 11.25 s, then the drop again. */
    const plans: ((id: string) => Plan)[] = [
      id => ({fromAssetId: id, toAssetId: null, phraseEnds: [], drops: [15], teaserWindows: [], teaserSource: null}),
      id => ({fromAssetId: id, toAssetId: null, phraseEnds: [11.25], drops: [], teaserWindows: [], teaserSource: null}),
      id => ({fromAssetId: id, toAssetId: null, phraseEnds: [], drops: [15], teaserWindows: [], teaserSource: null}),
    ];
    /**
     * One render: a hot deck A (driven over full scale) through the master graph; the performer (or none) decides bar by bar
     * before rendering and each allowed intent is scheduled on the rack as the DJ owner on its bar line.
     */
    async function render(mode: 'performer' | 'off' | 'none', seed = 7) {
      const frames = seconds * rate, ctx = new OfflineAudioContext(2, frames, rate);
      const out = ctx.createGain(); out.connect(ctx.destination);
      const master = new PlayerMaster(ctx, out);
      const rack = await master.ready;
      if (!rack?.enabled) throw new Error(`Rack not active: ${master.state().disabledReason}`);
      const buffer = ctx.createBuffer(2, frames, rate);
      for (let c = 0; c < 2; c++) {
        const d = buffer.getChannelData(c), f = 110 + 55 * c;
        for (let i = 0; i < frames; i++) {
          const pulse = Math.floor(i / (barFrames / 8)) % 2 ? 1 : 0.4;
          d[i] = 1.2 * pulse * (Math.sign(Math.sin(2 * Math.PI * f * i / rate)) * 0.7 + 0.3 * Math.sin(2 * Math.PI * 3 * f * i / rate));
        }
      }
      const node = ctx.createBufferSource(); node.buffer = buffer;
      node.connect(master.decks.a.input); node.start(0);
      master.decks.a.createOwner().setLifetime(0, frames);
      const decisions: unknown[] = [];
      let gateEntries = 0;
      if (mode !== 'none') {
        const performer = new AutonomousPerformer({seed});
        let frame = 0, barFrame = 0;
        const context = (): Ctx => ({frame, sampleRate: rate, hold: false, fxOff: false, owners: {echo: 'dj', reverb: 'dj', riser: 'dj', impact: 'dj'},
          grids: {a: 'analysis', b: null}, handover: 'none', moves: {a: 'none', b: 'none'}});
        const execute = (action: Action): Exec => {
          const seedOf = (at: number) => at % 0x7fffffff;
          const r = action.kind === 'echo-throw' ? rack.echoThrow({source: 'deck-a', owner: 'dj', atFrame: barFrame, beats: action.beats, bpm, delayBeats: action.delay})
            : action.kind === 'reverb-throw' ? rack.reverbThrow({source: 'deck-a', owner: 'dj', atFrame: barFrame, beats: action.beats, bpm})
            : action.kind === 'riser' ? rack.riser({owner: 'dj', bpm, bars: action.bars, endFrame: barFrame + Math.round(action.bars * barFrames), seed: seedOf(barFrame)})
            : rack.impact({owner: 'dj', atFrame: barFrame, seed: seedOf(barFrame)});
          return r.status === 'prepared' ? {status: 'prepared', reason: `${r.slot} prepared`, fx: {slot: r.slot, atFrame: r.atFrame, closeFrame: r.closeFrame, endFrame: r.endFrame}}
            : {status: 'refused', reason: `${r.reason}: ${r.detail}`};
        };
        const port = {
          engineIntent: (gate: Gate, intent: Parameters<Gate['request']>[0]) => gate.request(intent, context(), execute),
          cancelEngineIntent: (gate: Gate, id: string) => gate.cancel(id, context(), () => ({status: 'refused', reason: 'rack: not used'})),
        };
        for (let s = 0; s < songs; s++) {
          const id = `fixture-song-${s + 1}`, start = Math.round(s * songBars * barFrames);
          for (let bar = 1; bar < songBars; bar++) {
            barFrame = start + Math.round(bar * barFrames); frame = barFrame - Math.round(0.2 * rate);
            decisions.push(...performer.tick({frame, enabled: mode === 'performer', auto: true, hold: false, fxOff: false, manual: false, handover: 'none',
              deck: {side: 'a', assetId: id, nextBarFrame: barFrame, nextBarSeconds: bar * barSeconds, barSeconds, songSeconds: songBars * barSeconds, measured: true},
              plan: plans[s]!(id)}, port));
          }
        }
        gateEntries = performer.record().intents.entries.length;
      }
      const rendered = await ctx.startRendering();
      return {buffer: rendered, decisions, gateEntries, latency: master.latencyFrames};
    }
    const one = await render('performer');
    let same = true;
    for (let k = 0; k < 2; k++) same &&= identical(one.buffer, (await render('performer')).buffer);
    const off = await render('off'), none = await render('none');
    return {performerDbtp: dbtp(one.buffer), deterministic: same, decisions: one.decisions, gateEntries: one.gateEntries,
      offGateEntries: off.gateEntries, offEqualsNone: identical(off.buffer, none.buffer), offVsPerformerDiff: maxDiff(off.buffer, one.buffer),
      noneDbtp: dbtp(none.buffer), latencyFrames: one.latency};
  });
  report.metrics = result;
  const m = result as {performerDbtp: number; deterministic: boolean; decisions: {kind: string; outcome: string; reason: string | null; atFrame: number | null; why: string}[];
    gateEntries: number; offGateEntries: number; offEqualsNone: boolean; offVsPerformerDiff: number; noneDbtp: number; latencyFrames: number};
  const prepared = m.decisions.filter(d => d.outcome === 'prepared');
  assert.ok(prepared.length >= 3, `the performer prepared ${prepared.length} gestures: ${JSON.stringify(m.decisions)}`);
  assert.ok(new Set(prepared.map(d => d.kind)).size >= 2, 'at least two gesture kinds rendered');
  report.checks.push(`performer over three fixture songs prepared ${prepared.map(d => `${d.kind} (${d.why})`).join(', ')}; ${m.decisions.length - prepared.length} refused by the gate caps`);
  // Same measurement tolerance as the rack gate (analyzer true-peak estimate vs the limiter's own oversampled detector).
  assert.ok(m.performerDbtp <= -1 + 0.05, `performer render ${m.performerDbtp} dBTP`);
  report.checks.push(`hot deck (+1.6 dBFS) with the performer's sweetening: master ${m.performerDbtp.toFixed(3)} dBTP (<= -1 dBTP, 0.05 dB analyzer tolerance)`);
  assert.equal(m.deterministic, true);
  report.checks.push('three renders with the performer (fresh performer, gate and OfflineAudioContext each time) are bit-identical');
  assert.equal(m.offGateEntries, 0, 'with the setting off the gate is never asked');
  assert.equal(m.offEqualsNone, true, 'off renders identically to no performer');
  assert.ok(m.offVsPerformerDiff > 1e-3, `the performer render differs from off (${m.offVsPerformerDiff}), so the comparison is meaningful`);
  report.checks.push(`booth setting off: zero gate calls and the render is bit-identical to a render with no performer at all (the performer render differs by ${m.offVsPerformerDiff.toFixed(4)})`);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.error = error instanceof Error ? error.stack ?? error.message : String(error);
  process.exitCode = 1; console.error(report.error);
} finally {
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  try { await browser?.close(); }
  finally {
    if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  }
}
