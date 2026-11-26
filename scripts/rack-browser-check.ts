/**
 * EMF-S22 increment 3b Chromium gate: renders the set player's master graph (web/player-master.ts, the same class
 * SmallPlayer builds in set mode) in OfflineAudioContext with the real true-peak AudioWorklet, two decks and the rack.
 * It drives the decks with buffer sources through DeckMixer lifetimes, not the full SmallPlayer/DJ (an offline context
 * cannot run the player's realtime resume/transition flow); the effect calls are the ones SmallPlayer.perform makes.
 * Generated fixtures only. Engineering evidence; listening and physical output are NOT TESTED, and
 * Safari/Firefox/macOS/Linux behaviour is NOT TESTED by this script on Windows.
 * Run after build: node dist/scripts/rack-browser-check.js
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
const output = join(root, 'artifacts', 'rack-browser');
await mkdir(output, {recursive: true});
const report = {
  platform: process.platform, node: process.version,
  source: execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim(),
  dirty: execFileSync('git', ['status', '--porcelain'], {cwd: root, encoding: 'utf8'}).trim().length !== 0,
  browser: '', checks: [] as string[], metrics: {} as Record<string, unknown>,
  scope: 'PlayerMaster graph (decks + rack + limiter + output) with buffer-source decks; not the full SmallPlayer/DJ',
  listening: 'NOT TESTED', physicalOutput: 'NOT TESTED', otherBrowsersAndOs: 'NOT TESTED', error: '',
};
const baseline = createDemoServer(root);
const server = createServer((req, res) => {
  if ((req.url ?? '').split('?')[0] !== '/rack-checks') { baseline.emit('request', req, res); return; }
  if (!/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(req.headers.host ?? '')) { res.writeHead(400); res.end(); return; }
  res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end('<!doctype html><meta charset="utf-8"><title>Rack checks</title><p>Player rack checks</p>');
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
  for (const path of ['/dist/web/player-master.js', '/dist/web/fx-rack.js', '/dist/web/true-peak-worklet.js', '/dist/web/deck-mixer.js']) {
    const served = await head(address.port, path);
    assert.equal(served.status, 200, `${path} must be servable by scripts/serve.ts`);
    assert.match(served.type, /^text\/javascript/);
  }
  report.checks.push('player master, rack, worklet and deck mixer are served by the unchanged demo server as text/javascript');

  browser = await chromium.launch({headless: true});
  report.browser = browser.version();
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/rack-checks');
  const result = await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const {PlayerMaster} = await load('/dist/web/player-master.js') as typeof import('../web/player-master.js');
    const {DeckMixer} = await load('/dist/web/deck-mixer.js') as typeof import('../web/deck-mixer.js');
    const {analyzeAudio} = await load('/dist/src/audio-analysis.js') as typeof import('../src/audio-analysis.js');
    const rate = 48000, bpm = 128, beat = Math.round(60 / bpm * rate);
    const dbtp = (b: AudioBuffer, from = 0, to = b.length): number => analyzeAudio({sample_rate: rate, channels: b.numberOfChannels,
      frames: to - from, format: 'float32', samples: Array.from({length: b.numberOfChannels}, (_, c) => Float64Array.from(b.getChannelData(c).subarray(from, to))),
      positive_rail: 1, negative_rail: -1}).true_peak.dbtp ?? -Infinity;
    const maxDiff = (a: AudioBuffer, b: AudioBuffer, from: number, to: number, shift = 0): number => {
      let m = 0;
      for (let c = 0; c < 2; c++) { const x = a.getChannelData(c), y = b.getChannelData(c); for (let i = from; i < to; i++) m = Math.max(m, Math.abs(x[i + shift]! - y[i]!)); }
      return m;
    };
    const identical = (a: AudioBuffer, b: AudioBuffer): boolean => {
      if (a.length !== b.length) return false;
      for (let c = 0; c < 2; c++) { const x = a.getChannelData(c), y = b.getChannelData(c); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false; }
      return true;
    };
    /** Deck material: a and b differ in pitch and rhythm; `hot` drives them well over full scale. */
    const deckSignal = (side: 'a' | 'b', hot: boolean) => (i: number, c: number): number => {
      const level = hot ? 1.2 : 0.15, f = side === 'a' ? 110 + 55 * c : 165 + 41 * c;
      const pulse = Math.floor(i / (beat / 2)) % 2 ? 1 : 0.4;
      return level * pulse * (side === 'a' ? Math.sign(Math.sin(2 * Math.PI * f * i / rate)) * 0.7 + 0.3 * Math.sin(2 * Math.PI * 3 * f * i / rate)
        : Math.sin(2 * Math.PI * f * i / rate + Math.PI / 4));
    };
    const source = (ctx: BaseAudioContext, frames: number, f: (i: number, c: number) => number): AudioBufferSourceNode => {
      const buffer = ctx.createBuffer(2, frames, rate);
      for (let c = 0; c < 2; c++) { const d = buffer.getChannelData(c); for (let i = 0; i < frames; i++) d[i] = f(i, c); }
      const node = ctx.createBufferSource(); node.buffer = buffer; return node;
    };
    type Fire = 'none' | 'all';
    /**
     * One render of the set master: deck A and deck B through the DeckMixer (lifetimes open), PlayerMaster's binary
     * summing tree, the rack and the limiter, then the volume/mute output at unity. `pre` renders the pre-3b topology
     * (DeckMixer straight into the output) for the no-effect comparison.
     */
    async function render(options: {seconds: number; hot: boolean; fire: Fire; pre?: boolean; fxOffAt?: number}) {
      const frames = options.seconds * rate, ctx = new OfflineAudioContext(2, frames, rate);
      const out = ctx.createGain(); out.connect(ctx.destination);
      let decks: InstanceType<typeof DeckMixer>, master: InstanceType<typeof PlayerMaster> | null = null;
      if (options.pre) decks = new DeckMixer(ctx, out);
      else {
        master = new PlayerMaster(ctx, out);
        const rack = await master.ready;
        if (!rack?.enabled) throw new Error(`Rack not active: ${master.state().disabledReason}`);
        decks = master.decks;
      }
      for (const side of ['a', 'b'] as const) {
        const node = source(ctx, frames, deckSignal(side, options.hot));
        node.connect(decks[side].input); node.start(0);
        decks[side].createOwner().setLifetime(0, frames);
      }
      const results: unknown[] = [];
      if (master && options.fire === 'all') {
        const rack = master.rack!;
        results.push(
          rack.echoThrow({source: 'deck-a', owner: 'you', atFrame: beat * 2, beats: 8, bpm, delayBeats: 0.75}),
          rack.reverbThrow({source: 'deck-b', owner: 'you', atFrame: beat * 2, beats: 8, bpm}),
          rack.riser({owner: 'you', bpm, bars: 2, endFrame: beat * 12, seed: (beat * 4) % 0x7fffffff}),
          rack.impact({owner: 'you', atFrame: beat * 12, seed: (beat * 12) % 0x7fffffff}));
        if (results.some(r => (r as {status: string}).status !== 'prepared')) throw new Error(JSON.stringify(results));
      }
      let offFrame = -1, silentBy = -1;
      if (master && options.fxOffAt !== undefined) {
        const rack = master.rack!;
        void ctx.suspend(options.fxOffAt).then(() => {
          const r = rack.fxOff();
          offFrame = Math.round(ctx.currentTime * rate);
          silentBy = r.status === 'off' ? r.silentByFrame : -2;
          return ctx.resume();
        });
      }
      const buffer = await ctx.startRendering();
      return {buffer, latency: master?.latencyFrames ?? 0, offFrame, silentBy, state: master?.state() ?? null};
    }

    const metrics: Record<string, unknown> = {};
    // 1. Two hot decks, every effect firing: master <= -1 dBTP; three renders in separate contexts bit-identical.
    const hot = await render({seconds: 10, hot: true, fire: 'all'});
    let same = true;
    for (let k = 0; k < 2; k++) same &&= identical(hot.buffer, (await render({seconds: 10, hot: true, fire: 'all'})).buffer);
    Object.assign(metrics, {hotMasterDbtp: dbtp(hot.buffer), hotDeterministic: same, latencyFrames: hot.latency, rackState: hot.state?.status});
    // Quiet decks plus every effect (the limiter mostly idle): also <= -1 dBTP.
    const quietFx = await render({seconds: 10, hot: false, fire: 'all'});
    metrics.quietWithFxDbtp = dbtp(quietFx.buffer);

    // 2. No effects: equals the pre-3b render delayed by exactly the limiter latency.
    const pre = await render({seconds: 4, hot: false, fire: 'none', pre: true});
    const dry = await render({seconds: 4, hot: false, fire: 'none'});
    const L = dry.latency;
    let leadSilent = 0;
    for (let c = 0; c < 2; c++) { const d = dry.buffer.getChannelData(c); for (let i = 0; i < L; i++) leadSilent = Math.max(leadSilent, Math.abs(d[i]!)); }
    let bestShift = -1, bestError = Infinity;
    for (let s = 0; s <= 2 * L + 8; s++) { const e = maxDiff(dry.buffer, pre.buffer, 0, pre.buffer.length - s, s); if (e < bestError) { bestError = e; bestShift = s; } }
    Object.assign(metrics, {noFxShiftFrames: L, noFxMaxErrorAtLatency: maxDiff(dry.buffer, pre.buffer, 0, pre.buffer.length - L, L),
      noFxLeadMax: leadSilent, noFxBestShift: bestShift, noFxBestError: bestError, noFxPeak: dbtp(pre.buffer)});

    // 3. FX off mid-effects: within 50 ms (plus the limiter delay) the output equals the no-effect render.
    const offAt = 1.5;
    const off = await render({seconds: 4, hot: false, fire: 'all', fxOffAt: offAt});
    const offFrame = off.offFrame, after = offFrame + Math.round(0.05 * rate) + off.latency;
    Object.assign(metrics, {fxOffFrame: offFrame, fxOffSilentBy: off.silentBy,
      fxOffWetBefore: maxDiff(off.buffer, dry.buffer, offFrame - 4800, offFrame),
      fxOffWetAfter50ms: maxDiff(off.buffer, dry.buffer, after, off.buffer.length),
      fxOffWetFirst5ms: maxDiff(off.buffer, dry.buffer, offFrame + off.latency, offFrame + off.latency + 240)});
    return metrics;
  });
  report.metrics = result;
  const m = result as Record<string, number | string | boolean>;
  assert.equal(m.rackState, 'active');
  assert.equal(m.latencyFrames, 72);
  // Same measurement tolerance as the 3a gate (analyzer true-peak estimate vs the limiter's own oversampled detector).
  assert.ok((m.hotMasterDbtp as number) <= -1 + 0.05, `hot master ${m.hotMasterDbtp} dBTP`);
  assert.ok((m.quietWithFxDbtp as number) <= -1 + 0.05, `quiet+fx master ${m.quietWithFxDbtp} dBTP`);
  report.checks.push(`two decks driven to +1.6 dBFS with echo, reverb, riser and impact firing: master ${(m.hotMasterDbtp as number).toFixed(3)} dBTP; quiet decks with every effect ${(m.quietWithFxDbtp as number).toFixed(3)} dBTP`);
  assert.equal(m.hotDeterministic, true);
  report.checks.push('three renders of two decks plus every effect in separate OfflineAudioContexts are bit-identical (binary summing tree)');
  assert.equal(m.noFxLeadMax, 0);
  assert.equal(m.noFxBestShift, m.noFxShiftFrames, `best alignment ${m.noFxBestShift} vs latency ${m.noFxShiftFrames}`);
  assert.ok((m.noFxMaxErrorAtLatency as number) <= 1e-6, `no-fx error ${m.noFxMaxErrorAtLatency}`);
  report.checks.push(`no effects: the render equals the pre-3b render (DeckMixer straight to the output) delayed by exactly ${m.noFxShiftFrames} frames (1.5 ms), max error ${m.noFxMaxErrorAtLatency}`);
  assert.ok((m.fxOffFrame as number) > 0 && (m.fxOffSilentBy as number) - (m.fxOffFrame as number) <= 0.05 * 48000 + 1);
  assert.ok((m.fxOffWetBefore as number) > 1e-3, `effects audible before FX off (${m.fxOffWetBefore})`);
  assert.ok((m.fxOffWetAfter50ms as number) <= 1e-6, `wet after 50 ms ${m.fxOffWetAfter50ms}`);
  report.checks.push(`FX off mid-effects: from 50 ms (+72-frame limiter delay) after the request the output equals the no-effect render (max difference ${m.fxOffWetAfter50ms}); before it differs by ${(m.fxOffWetBefore as number).toFixed(4)}`);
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
