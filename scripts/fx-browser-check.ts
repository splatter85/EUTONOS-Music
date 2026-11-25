/**
 * EMF-S22 increment 3a Chromium gate: loads the true-peak AudioWorklet for real (through the
 * unchanged demo server) and measures OfflineAudioContext renders of the FxRack.
 * Generated fixtures only. Engineering evidence; listening and physical output are NOT TESTED,
 * and Safari/Firefox/macOS/Linux worklet behaviour is NOT TESTED by this script on Windows.
 * Run after build: node dist/scripts/fx-browser-check.js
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
const output = join(root, 'artifacts', 'fx-browser');
await mkdir(output, {recursive: true});
const report = {
  platform: process.platform, node: process.version,
  source: execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim(),
  dirty: execFileSync('git', ['status', '--porcelain'], {cwd: root, encoding: 'utf8'}).trim().length !== 0,
  browser: '', checks: [] as string[], metrics: {} as Record<string, unknown>,
  listening: 'NOT TESTED', physicalOutput: 'NOT TESTED', otherBrowsersAndOs: 'NOT TESTED', error: '',
};
// The page itself is synthetic; every module (including the worklet) comes from the unchanged demo server.
const baseline = createDemoServer(root);
const server = createServer((req, res) => {
  if ((req.url ?? '').split('?')[0] !== '/fx-checks') { baseline.emit('request', req, res); return; }
  if (!/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(req.headers.host ?? '')) { res.writeHead(400); res.end(); return; }
  res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end('<!doctype html><meta charset="utf-8"><title>FX rack checks</title><p>FX rack checks</p>');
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
  for (const path of ['/dist/web/true-peak-worklet.js', '/dist/web/true-peak-limiter.js', '/dist/web/fx-rack.js', '/dist/web/fx-sources.js']) {
    const served = await head(address.port, path);
    assert.equal(served.status, 200, `${path} must be servable by scripts/serve.ts`);
    assert.match(served.type, /^text\/javascript/);
  }
  report.checks.push('worklet, limiter core, rack and generators are served by the unchanged demo server as text/javascript');

  browser = await chromium.launch({headless: true});
  report.browser = browser.version();
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/fx-checks');
  const result = await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const {FxRack} = await load('/dist/web/fx-rack.js') as typeof import('../web/fx-rack.js');
    const {analyzeAudio} = await load('/dist/src/audio-analysis.js') as typeof import('../src/audio-analysis.js');
    const rate = 48000;
    const dbtp = (b: AudioBuffer, from = 0, to = b.length): number => analyzeAudio({sample_rate: rate, channels: b.numberOfChannels,
      frames: to - from, format: 'float32', samples: Array.from({length: b.numberOfChannels}, (_, c) => Float64Array.from(b.getChannelData(c).subarray(from, to))),
      positive_rail: 1, negative_rail: -1}).true_peak.dbtp ?? -Infinity;
    const absMax = (b: AudioBuffer, from: number, to: number): number => {
      let m = 0; for (let c = 0; c < b.numberOfChannels; c++) { const d = b.getChannelData(c); for (let i = Math.max(0, from); i < Math.min(to, d.length); i++) m = Math.max(m, Math.abs(d[i]!)); }
      return m;
    };
    const fill = (ctx: BaseAudioContext, frames: number, f: (i: number, c: number) => number): AudioBufferSourceNode => {
      const buffer = ctx.createBuffer(2, frames, rate);
      for (let c = 0; c < 2; c++) { const d = buffer.getChannelData(c); for (let i = 0; i < frames; i++) d[i] = f(i, c); }
      const src = ctx.createBufferSource(); src.buffer = buffer; return src;
    };
    const metrics: Record<string, unknown> = {};

    // 1. Latency and identity below the ceiling (rack idle, real worklet).
    {
      const ctx = new OfflineAudioContext(2, rate, rate);
      const rack = await FxRack.create(ctx, ctx.destination);
      if (!rack.enabled) throw new Error(`Worklet did not load: ${rack.disabledReason}`);
      const src = fill(ctx, rate, (i, c) => (i === 1000 ? 0.5 : 0) + 0.3 * Math.sin(2 * Math.PI * (220 + 110 * c) * i / rate) * (i > 2000 ? 1 : 0));
      src.connect(rack.input); src.start(0);
      const out = await ctx.startRendering(), input = src.buffer!;
      let peakAt = -1; const d0 = out.getChannelData(0);
      for (let i = 0; i < 1900; i++) if (Math.abs(d0[i]!) > 0.25) { peakAt = i; break; }
      const latency = peakAt - 1000;
      let maxError = 0;
      for (let c = 0; c < 2; c++) {
        const o = out.getChannelData(c), x = input.getChannelData(c);
        for (let i = latency; i < out.length; i++) maxError = Math.max(maxError, Math.abs(o[i]! - x[i - latency]!));
      }
      Object.assign(metrics, {latencyFrames: latency, reportedLatencyFrames: rack.latencyFrames, latencyMs: latency / rate * 1000, identityMaxError: maxError});
    }

    // 2. Hot fixtures with the rack firing: master true peak <= -1 dBTP.
    async function hotRender(): Promise<AudioBuffer> {
      const seconds = 12, ctx = new OfflineAudioContext(2, seconds * rate, rate);
      const rack = await FxRack.create(ctx, ctx.destination);
      if (!rack.enabled) throw new Error(`Worklet did not load: ${rack.disabledReason}`);
      // +3.5 dBFS square / inter-sample-over material, stereo, plus a hot sine.
      const src = fill(ctx, seconds * rate, (i, c) => {
        const square = Math.floor(i / 61) % 2 ? 1.2 : -1.2;
        const isp = Math.sin(2 * Math.PI * i / 4 + Math.PI / 4 + c);
        return i < 4 * rate ? square : i < 8 * rate ? 1.4 * isp : 0.9 * square + 0.6 * Math.sin(2 * Math.PI * 97 * i / rate);
      });
      src.connect(rack.input); src.start(0);
      if (rack.connectSource('deck-a', src).status !== 'connected') throw new Error('source refused');
      const bpm = 128, beat = Math.round(60 / bpm * rate);
      const results = [
        rack.echoThrow({source: 'deck-a', owner: 'you', atFrame: beat, beats: 8, bpm, delayBeats: 0.75, feedback: 0.45, wet: 0.5}),
        rack.reverbThrow({source: 'deck-a', owner: 'dj', atFrame: beat * 2, beats: 8, bpm, wet: 0.5}),
        rack.riser({owner: 'dj', bpm, bars: 4, endFrame: beat * 20, seed: 11}),
        rack.impact({owner: 'you', atFrame: beat * 20, seed: 12, seconds: 2}),
      ];
      if (results.some(r => r.status !== 'prepared')) throw new Error(JSON.stringify(results));
      return ctx.startRendering();
    }
    // Three separate contexts: Chromium's per-input summing order varies between contexts, so this
    // also guards the rack's binary summing tree (fx-rack.ts pairTree).
    const hot = await hotRender();
    let identical = true;
    for (let k = 0; k < 2; k++) {
      const again = await hotRender();
      identical &&= hot.length === again.length;
      for (let c = 0; c < 2 && identical; c++) { const a = hot.getChannelData(c), b = again.getChannelData(c); for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { identical = false; break; } }
    }
    Object.assign(metrics, {hotMasterDbtp: dbtp(hot), hotDeterministic: identical});

    // 3. Echo delay +-1 frame, throw closes at N beats, tail <= 8 s (rack-only output: dry not summed).
    async function rackOnly(seconds: number, signal: (i: number) => number, act: (rack: import("../web/fx-rack.js").FxRack, ctx: OfflineAudioContext) => unknown) {
      const ctx = new OfflineAudioContext(2, seconds * rate, rate);
      const rack = await FxRack.create(ctx, ctx.destination);
      if (!rack.enabled) throw new Error(`Worklet did not load: ${rack.disabledReason}`);
      const src = fill(ctx, seconds * rate, i => signal(i));
      src.start(0);
      if (rack.connectSource('deck-a', src).status !== 'connected') throw new Error('source refused');
      const prepared = act(rack, ctx);
      return {out: await ctx.startRendering(), prepared: prepared as {status: string; atFrame: number; closeFrame: number; endFrame: number; detail?: Record<string, number>}, latency: rack.latencyFrames};
    }
    {
      const bpm = 128, at = 9600, impulse = 24000;
      const {out, prepared, latency} = await rackOnly(3, i => i === impulse ? 1 : 0,
        rack => rack.echoThrow({source: 'deck-a', owner: 'you', atFrame: at, beats: 4, bpm, delayBeats: 0.75, feedback: 0, wet: 0.5}));
      const d = out.getChannelData(0);
      let best = 0, bestAt = -1; for (let i = 0; i < d.length; i++) if (Math.abs(d[i]!) > best) { best = Math.abs(d[i]!); bestAt = i; }
      const measuredDelay = bestAt - impulse - latency;
      Object.assign(metrics, {echoExpectedFrames: 0.75 * 60 / bpm * rate, echoMeasuredFrames: measuredDelay, echoPrepared: prepared.status});
    }
    {
      const bpm = 120, at = 4800, beats = 2;
      const {out, prepared, latency} = await rackOnly(4, i => 0.5 * Math.sin(2 * Math.PI * 440 * i / rate),
        rack => rack.echoThrow({source: 'deck-a', owner: 'you', atFrame: at, beats, bpm, delayBeats: 0.25, feedback: 0, wet: 0.5}));
      const delayFrames = Math.round(0.25 * 60 / bpm * rate);
      const before = absMax(out, prepared.closeFrame - 4800 + delayFrames + latency, prepared.closeFrame - 2400 + delayFrames + latency);
      const after = absMax(out, prepared.closeFrame + delayFrames + latency + 2, out.length);
      Object.assign(metrics, {throwCloseBeatsFrames: prepared.closeFrame - prepared.atFrame, throwExpectedFrames: beats * 60 / bpm * rate,
        throwOpenLevel: before, throwAfterCloseLevel: after});
    }
    {
      const bpm = 120;
      const {out, prepared, latency} = await rackOnly(16, i => i < rate * 2 ? 0.5 * Math.sin(2 * Math.PI * 330 * i / rate) : 0,
        rack => rack.echoThrow({source: 'deck-a', owner: 'dj', atFrame: 4800, beats: 2, bpm, delayBeats: 4, feedback: 0.45, wet: 0.5}));
      Object.assign(metrics, {tailFrames: prepared.endFrame - prepared.closeFrame, tailSeconds: (prepared.endFrame - prepared.closeFrame) / rate,
        tailLevelBeforeEnd: absMax(out, prepared.endFrame - rate + latency, prepared.endFrame - rate / 2 + latency),
        tailLevelAfterEnd: absMax(out, prepared.endFrame + latency + 1, out.length)});
    }
    // 4. FX off mid-throw: silent within 50 ms (+ limiter latency).
    {
      const ctx = new OfflineAudioContext(2, 4 * rate, rate);
      const rack = await FxRack.create(ctx, ctx.destination);
      const src = fill(ctx, 4 * rate, i => 0.5 * Math.sin(2 * Math.PI * 523 * i / rate)); src.start(0);
      rack.connectSource('deck-a', src);
      rack.echoThrow({source: 'deck-a', owner: 'you', atFrame: 4800, beats: 6, bpm: 120, delayBeats: 0.5, feedback: 0.4, wet: 0.5});
      rack.reverbThrow({source: 'deck-a', owner: 'you', atFrame: 4800, beats: 6, bpm: 120, wet: 0.5});
      rack.impact({owner: 'you', atFrame: 1.2 * rate, seed: 4, seconds: 2});
      let offAt = -1;
      const offTime = 1.25;
      void ctx.suspend(offTime).then(() => { const r = rack.fxOff(); offAt = r.status === 'off' ? Math.ceil(ctx.currentTime * rate) : -2; return ctx.resume(); });
      const out = await ctx.startRendering();
      Object.assign(metrics, {fxOffFrame: offAt, fxOffLevelBefore: absMax(out, offAt - 4800, offAt),
        fxOffLevelAfter50ms: absMax(out, offAt + Math.round(0.05 * rate) + rack.latencyFrames, out.length),
        fxOffLevelFirst5ms: absMax(out, offAt + rack.latencyFrames, offAt + rack.latencyFrames + 240)});
    }
    // 5. Riser and impact peaks, isolated (rack trim -3 dB applies after the generator cap).
    {
      const {out} = await rackOnly(5, () => 0, rack => rack.riser({owner: 'dj', bpm: 128, bars: 2, endFrame: Math.round(2 * 4 * 60 / 128 * rate) + 4800, seed: 21}));
      const {out: hit} = await rackOnly(3, () => 0, rack => rack.impact({owner: 'dj', atFrame: 4800, seed: 22, seconds: 2}));
      Object.assign(metrics, {riserOutputDbtp: dbtp(out), impactOutputDbtp: dbtp(hit)});
    }
    // 6. Worklet load failure: rack disabled, dry path bit-identical, no added latency.
    {
      const ctx = new OfflineAudioContext(2, rate / 2, rate);
      const rack = await FxRack.create(ctx, ctx.destination, {loadLimiter: async c => {
        try { await c.audioWorklet.addModule('/dist/web/does-not-exist-worklet.js'); return {status: 'failed', reason: 'unexpected load'}; }
        catch (error) { return {status: 'failed', reason: `addModule rejected: ${String(error)}`}; }
      }});
      const src = fill(ctx, rate / 2, (i, c) => 0.7 * Math.sin(2 * Math.PI * (300 + c * 7) * i / rate)); src.connect(rack.input); src.start(0);
      const refusal = rack.impact({owner: 'you', atFrame: 4800, seed: 1});
      const out = await ctx.startRendering();
      let maxError = 0;
      for (let c = 0; c < 2; c++) { const o = out.getChannelData(c), x = src.buffer!.getChannelData(c); for (let i = 0; i < o.length; i++) maxError = Math.max(maxError, Math.abs(o[i]! - x[i]!)); }
      Object.assign(metrics, {failureEnabled: rack.enabled, failureReason: rack.disabledReason, failureRefusal: refusal.status === 'refused' ? refusal.reason : refusal.status, failureDryMaxError: maxError});
    }
    return metrics;
  });
  report.metrics = result;
  const m = result as Record<string, number | string | boolean>;
  assert.equal(m.latencyFrames, 72); assert.equal(m.reportedLatencyFrames, 72);
  assert.ok((m.identityMaxError as number) <= 1e-6, `identity ${m.identityMaxError}`);
  report.checks.push(`real worklet latency ${m.latencyFrames} frames (${(m.latencyMs as number).toFixed(3)} ms at 48 kHz); below the ceiling output equals input delayed, max error ${m.identityMaxError}`);
  assert.ok((m.hotMasterDbtp as number) <= -1 + 0.05, `hot master ${m.hotMasterDbtp} dBTP`);
  assert.equal(m.hotDeterministic, true);
  report.checks.push(`hot fixtures (+3.5 dBFS square / inter-sample overs) with echo, reverb, riser and impact firing: master ${(m.hotMasterDbtp as number).toFixed(3)} dBTP; three renders bit-identical`);
  assert.ok(Math.abs((m.echoMeasuredFrames as number) - (m.echoExpectedFrames as number)) <= 1, `echo ${m.echoMeasuredFrames} vs ${m.echoExpectedFrames}`);
  report.checks.push(`echo delay measured ${m.echoMeasuredFrames} frames vs beat fraction ${m.echoExpectedFrames}`);
  assert.equal(m.throwCloseBeatsFrames, m.throwExpectedFrames);
  assert.ok((m.throwOpenLevel as number) > 0.05 && (m.throwAfterCloseLevel as number) <= 1e-6, `throw ${m.throwOpenLevel} -> ${m.throwAfterCloseLevel}`);
  report.checks.push('a 2-beat throw closes at 2 beats: wet return silent after close + one delay');
  assert.ok((m.tailSeconds as number) <= 8 && (m.tailLevelBeforeEnd as number) > 1e-4 && (m.tailLevelAfterEnd as number) <= 1e-6);
  report.checks.push(`feedback 0.45 / 2 s delay tail force-closed at ${m.tailSeconds} s`);
  assert.ok((m.fxOffFrame as number) > 0 && (m.fxOffLevelBefore as number) > 0.05 && (m.fxOffLevelAfter50ms as number) <= 1e-6 &&
    (m.fxOffLevelFirst5ms as number) > 1e-3, JSON.stringify({b: m.fxOffLevelBefore, a: m.fxOffLevelAfter50ms, f: m.fxOffLevelFirst5ms}));
  report.checks.push('FX off mid-throw: wet returns ramp (not cut) and are silent within 50 ms plus limiter latency');
  assert.ok((m.riserOutputDbtp as number) <= -12 && (m.impactOutputDbtp as number) <= -9);
  report.checks.push(`riser ${(m.riserOutputDbtp as number).toFixed(2)} dBTP and impact ${(m.impactOutputDbtp as number).toFixed(2)} dBTP at the rack output (after -3 dB trim)`);
  assert.equal(m.failureEnabled, false); assert.equal(m.failureRefusal, 'rack-disabled'); assert.equal(m.failureDryMaxError, 0);
  report.checks.push('worklet load failure: rack disabled, actions refused, dry path bit-identical with no added latency');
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
