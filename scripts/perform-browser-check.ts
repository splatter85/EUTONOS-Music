/**
 * EMF-S22 increment 1 Chromium gate: beat jumps through the real RecordedSource splice and the shared transport map,
 * measured in OfflineAudioContext renders (suspend/resume drives the audio clock; no timers). Generated click-track and
 * sine fixtures only. Engineering evidence; listening and physical output are NOT TESTED, and Safari/Firefox/macOS/Linux
 * are NOT TESTED by this script on Windows.
 * Run after build: node dist/scripts/perform-browser-check.js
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
const output = join(root, 'artifacts', 'perform-browser');
await mkdir(output, {recursive: true});
const report = {
  platform: process.platform, node: process.version,
  source: execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim(),
  dirty: execFileSync('git', ['status', '--porcelain'], {cwd: root, encoding: 'utf8'}).trim().length !== 0,
  browser: '', checks: [] as string[], metrics: {} as Record<string, unknown>,
  listening: 'NOT TESTED', physicalOutput: 'NOT TESTED', otherBrowsersAndOs: 'NOT TESTED', error: '',
};
const baseline = createDemoServer(root);
const server = createServer((req, res) => {
  if ((req.url ?? '').split('?')[0] !== '/perform-checks') { baseline.emit('request', req, res); return; }
  if (!/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(req.headers.host ?? '')) { res.writeHead(400); res.end(); return; }
  res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end('<!doctype html><meta charset="utf-8"><title>Beat jump checks</title><p>Beat jump checks</p>');
});
const get = (port: number, path: string) => new Promise<{status: number; type: string; body: string}>((resolve, reject) => {
  const r = httpRequest({host: '127.0.0.1', port, path, method: 'GET'}, res => {
    let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
    res.on('end', () => resolve({status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body}));
  });
  r.on('error', reject); r.end();
});

let browser: Browser | undefined;
try {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  for (const path of ['/dist/web/transport-map.js', '/dist/web/perform-controls.js', '/dist/src/web-audio.js']) {
    const served = await get(address.port, path);
    assert.equal(served.status, 200, `${path} must be servable by scripts/serve.ts`);
    assert.match(served.type, /^text\/javascript/);
  }
  const studio = await get(address.port, '/studio.html');
  assert.equal(studio.status, 200);
  assert.match(studio.body, /<details id="set-perform"[^>]*\bhidden\b/, 'the performance row is hidden until a set loads');
  report.checks.push('transport map, controls and source are served unchanged; Studio keeps the performance row hidden outside a set');

  browser = await chromium.launch({headless: true});
  report.browser = browser.version();
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/perform-checks');
  const result = await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const {RecordedSource, WebAudioClock} = await load('/dist/src/web-audio.js') as typeof import('../src/web-audio.js');
    const {TransportMap, resolveTransportGrid} = await load('/dist/web/transport-map.js') as typeof import('../web/transport-map.js');
    type Asset = import('../src/pack-types.js').AudioAsset;
    const rate = 48000, bpm = 123, first = 1000, songFrames = 40 * rate, startClock = 1280, beat = 60 * rate / bpm;
    const asset = {id: 'click-123', revision: 1, title: 'Click track', source_kind: 'recording', eligibility: 'fixture-only',
      rights: {allowed_uses: ['playback']}, file: {path: 'click.wav', sha256: 'c'.repeat(64), sample_rate: rate, channels: 1, frames: songFrames},
      timing: {bpm, first_downbeat_frame: first}, cues: [{id: 'in', kind: 'entry', position_quarters: 0}]} as unknown as Asset;
    // Click track: a 2 kHz decaying burst exactly on every beat of the song's own grid (silence between).
    const clicks = new AudioBuffer({numberOfChannels: 1, length: songFrames, sampleRate: rate});
    { const d = clicks.getChannelData(0);
      for (let k = 0; first + k * beat < songFrames - 600; k++) {
        const c = Math.round(first + k * beat);
        for (let i = 0; i < 600; i++) d[c + i] = 0.8 * Math.exp(-i / 90) * Math.cos(2 * Math.PI * 2000 * i / rate);
      } }
    const sine = new AudioBuffer({numberOfChannels: 1, length: songFrames, sampleRate: rate});
    { const d = sine.getChannelData(0); for (let i = 0; i < songFrames; i++) d[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / rate); }
    const grid = resolveTransportGrid({asset, sampleRate: rate});

    interface Move {at: number; end: number; from: number; to: number}
    type Step = (source: InstanceType<typeof RecordedSource>, clock: InstanceType<typeof WebAudioClock>, now: number) => void;
    const render = async (buffer: AudioBuffer, seconds: number, steps: Array<[number, Step]>): Promise<Float32Array> => {
      const ctx = new OfflineAudioContext(1, seconds * rate, rate), clock = new WebAudioClock(ctx);
      const source = new RecordedSource(ctx, {asset, buffer}, ctx.destination, {allowFixtures: true});
      await source.prepare(clock);
      source.scheduleStart({at: clock.stamp(startClock), entryCueId: 'in'});
      const failures: string[] = [];
      for (const [frame, step] of steps) {
        if (frame % 128) throw new Error('Suspend frames must be render-quantum aligned.');
        void ctx.suspend(frame / rate).then(() => {
          try { step(source, clock, clock.currentFrame); } catch (error) { failures.push(String(error)); }
          void ctx.resume();
        });
      }
      const rendered = await ctx.startRendering();
      if (failures.length) throw new Error(failures.join('; '));
      return rendered.getChannelData(0).slice();
    };
    /** Schedules a quantized jump the way the player does: transport map anchored at the audio clock "now". */
    const jump = (beats: number, quantize: 'beat' | 'bar' | 'off', moves: Move[]): Step => (source, clock, now) => {
      const map = new TransportMap({sampleRate: rate, nativeFrames: songFrames, base: {clockFrame: now, nativeFrame: source.playheadNative(now)}, grid});
      const at = map.nextQuantum(now, quantize), from = map.sourceAt(at), to = map.jumpTarget(from, beats);
      if (!map.targetInRange(to)) throw new Error('target out of range');
      source.scheduleSegment(clock.stamp(at), to, map.spliceFrames);
      moves.push({at, end: at + map.spliceFrames, from, to});
    };
    const onsets = (x: Float32Array, from: number, to: number): number[] => {
      const out: number[] = []; let quiet = 0;
      for (let i = Math.max(0, from); i < Math.min(to, x.length); i++) {
        if (Math.abs(x[i]!) > 0.05) { if (quiet >= 2000) out.push(i); quiet = 0; } else quiet++;
      }
      return out;
    };
    /** Clock-domain grid line nearest to `frame` for the song as started (no move): the beat grid the listener hears. */
    const gridError = (frame: number): number => {
      const k = Math.round((frame - startClock) / beat);
      return Math.abs(frame - (startClock + Math.round(first + k * beat) - first));
    };
    const maxDiff = (a: Float32Array, b: Float32Array): number => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!)); return m; };
    /** Largest |out - native| over [from, to) given the native frame playing at clock `clock0`. */
    const sourceError = (out: Float32Array, buffer: AudioBuffer, from: number, to: number, clock0: number, native0: number): number => {
      const d = buffer.getChannelData(0); let m = 0;
      for (let f = from; f < to; f++) m = Math.max(m, Math.abs(out[f]! - d[native0 + f - clock0]!));
      return m;
    };
    const metrics: Record<string, unknown> = {};
    const fails: string[] = [];
    const need = (ok: boolean, what: string): void => { if (!ok) fails.push(what); };

    // 1. Untouched source: identical to a plain buffer source (no move adds nothing to the graph).
    const untouched = await render(clicks, 12, []);
    {
      const ctx = new OfflineAudioContext(1, 12 * rate, rate), n = ctx.createBufferSource();
      n.buffer = clicks; n.connect(ctx.destination); n.start(startClock / rate, first / rate);
      const plain = (await ctx.startRendering()).getChannelData(0);
      metrics.untouchedVsPlainMaxDiff = maxDiff(untouched, plain);
      need(metrics.untouchedVsPlainMaxDiff === 0, 'an untouched RecordedSource renders bit-identically to a plain buffer source');
    }

    // 2. Quantized jumps on the click track: forward 8 beats on the next beat, then back 16 on the next bar,
    //    then +1 unquantized. Every onset after each splice stays on the listener's beat grid.
    const plan = (into: Move[]): Array<[number, Step]> =>
      [[750 * 128, jump(8, 'beat', into)], [1500 * 128, jump(-16, 'bar', into)], [2250 * 128, jump(4, 'off', into)]];
    const moves: Move[] = [];
    const jumped = await render(clicks, 12, plan(moves));
    const again = await render(clicks, 12, plan([]));
    metrics.moves = moves;
    need(moves.length === 3, 'three moves scheduled');
    metrics.repeatRenderMaxDiff = maxDiff(jumped, again);
    need(metrics.repeatRenderMaxDiff === 0, 'the same jumps render bit-identically twice');
    let worstGrid = 0, counted = 0, worstSource = 0;
    for (let i = 0; i < moves.length; i++) {
      const m = moves[i]!, next = moves[i + 1]?.at ?? 12 * rate - 1000;
      const found = onsets(jumped, m.end + 1, next);
      counted += found.length;
      for (const f of found) worstGrid = Math.max(worstGrid, gridError(f));
      worstSource = Math.max(worstSource, sourceError(jumped, clicks, m.end, next, m.at, m.to));
      const expected = Math.floor((next - m.end - 2600) / beat);
      need(found.length >= expected, `move ${i}: ${found.length} onsets after the splice, expected at least ${expected}`);
    }
    worstSource = Math.max(worstSource, sourceError(jumped, clicks, startClock, moves[0]!.at, startClock, first));
    metrics.onsetsAfterJumps = counted;
    metrics.worstOnsetGridErrorFrames = worstGrid;
    metrics.worstOnsetGridErrorMs = 1000 * worstGrid / rate;
    metrics.outsideSpliceMaxDiffFromNative = worstSource;
    need(worstGrid <= 48, `onsets after every jump within +-1 ms of the beat grid (worst ${worstGrid} frames)`);
    need(worstSource <= 1e-6, `outside the splices the output is the native recording from the target (worst ${worstSource})`);
    need(moves[0]!.to - moves[0]!.from > 7.99 * beat && moves[0]!.to - moves[0]!.from < 8.01 * beat, 'first move is +8 beats');
    need(moves[1]!.from - moves[1]!.to > 15.99 * beat && moves[1]!.from - moves[1]!.to < 16.01 * beat, 'second move is -16 beats');
    // The bar-quantized move fired on a downbeat of the song's grid.
    { const k = Math.round((moves[1]!.from - first) / (4 * beat)); metrics.barMoveDownbeatErrorFrames = Math.abs(moves[1]!.from - (first + k * 4 * beat));
      need((metrics.barMoveDownbeatErrorFrames as number) <= 1, 'the bar-quantized move fires on a downbeat'); }

    // 3. Splice continuity on a sine: no hard cut (sample-to-sample steps stay near the sine's own slope).
    const sineMoves: Move[] = [];
    const spliced = await render(sine, 6, [[750 * 128, jump(1, 'off', sineMoves)]]);
    {
      const m = sineMoves[0]!, natural = 0.5 * 2 * Math.PI * 440 / rate;
      let step = 0; for (let f = m.at - 2; f < m.end + 2; f++) step = Math.max(step, Math.abs(spliced[f + 1]! - spliced[f]!));
      let before = 0; for (let f = m.at - 4800; f < m.at - 2; f++) before = Math.max(before, Math.abs(spliced[f + 1]! - spliced[f]!));
      const d = sine.getChannelData(0), hardCut = Math.abs(d[m.to]! - d[m.from - 1]!);
      let peak = 0; for (let f = m.at; f < m.end; f++) peak = Math.max(peak, Math.abs(spliced[f]!));
      Object.assign(metrics, {spliceMaxStep: step, steadyMaxStep: before, sineNaturalMaxStep: natural, hardCutStepWouldBe: hardCut, splicePeak: peak});
      need(step <= 2 * natural, `splice discontinuity bounded: max step ${step} <= 2x the sine's own ${natural}`);
      need(peak <= 0.5 * Math.SQRT2 + 1e-3, `equal-power splice peak ${peak} <= sqrt(2) x the source amplitude`);
    }

    // 4. Refusals and cancellation: a move cannot be scheduled while splicing; a cancelled move renders as if never made.
    {
      const probe: string[] = [];
      const m: Move[] = [];
      const firstStep = jump(4, 'beat', m);
      const spliceProbe: Step = (source, _clock, now) => { probe.push(source.segmentReadiness(now) ?? 'ready'); };
      // Find a quantum-aligned frame inside the splice of a jump fired from frame 96000.
      const map = new TransportMap({sampleRate: rate, nativeFrames: songFrames, base: {clockFrame: 96000, nativeFrame: first + 96000 - startClock}, grid});
      const at = map.nextQuantum(96000, 'beat'), inside = Math.ceil((at + 1) / 128) * 128;
      need(inside < at + map.spliceFrames, 'a quantum boundary lies inside the splice');
      await render(clicks, 4, [[96000, firstStep], [inside, spliceProbe]]);
      metrics.duringSpliceReadiness = probe[0];
      need(/splicing/.test(probe[0] ?? ''), 'a second move is refused while the splice runs');
      const cancelled: boolean[] = [];
      const withCancel = await render(clicks, 12, [[96000, jump(8, 'beat', [])], [96000 + 512, source => { cancelled.push(source.cancelSegment()); }]]);
      metrics.cancelReturned = cancelled[0];
      metrics.cancelledVsUntouchedMaxDiff = maxDiff(withCancel, untouched);
      need(cancelled[0] === true, 'cancel before the fire frame succeeds');
      need(metrics.cancelledVsUntouchedMaxDiff === 0, 'a cancelled move renders bit-identically to no move');
    }
    return {metrics, fails};
  });
  Object.assign(report.metrics, result.metrics);
  assert.deepEqual(result.fails, [], result.fails.join('\n'));
  report.checks.push('untouched source is bit-identical to a plain buffer source; repeated jump renders are bit-identical');
  report.checks.push(`onsets after +8 (beat), -16 (bar) and +4 (unquantized) jumps within ${(result.metrics.worstOnsetGridErrorMs as number).toFixed(3)} ms of the beat grid (limit 1 ms)`);
  report.checks.push('outside the 10 ms splices the output equals the native recording from the jump target');
  report.checks.push(`sine splice max step ${(result.metrics.spliceMaxStep as number).toFixed(4)} vs a hard cut's ${(result.metrics.hardCutStepWouldBe as number).toFixed(4)} (bound 2x natural slope)`);
  report.checks.push('a second move is refused mid-splice; a cancelled move renders bit-identically to no move');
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
