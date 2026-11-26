/**
 * EMF-S22 increment 2b Chromium gate: hot cue trigger, slip loop (auto-exit and release), beat roll and live nudge
 * through the real RecordedSource and the shared transport map / loop passage renderer, measured in
 * OfflineAudioContext renders (suspend/resume drives the audio clock; no timers). Generated click-track and sine
 * fixtures only. Engineering evidence; listening and physical output are NOT TESTED, and Safari/Firefox/macOS/Linux
 * are NOT TESTED by this script on Windows.
 * Run after build: node dist/scripts/perform-2b-browser-check.js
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
const output = join(root, 'artifacts', 'perform-2b-browser');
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
  if ((req.url ?? '').split('?')[0] !== '/perform-2b-checks') { baseline.emit('request', req, res); return; }
  if (!/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(req.headers.host ?? '')) { res.writeHead(400); res.end(); return; }
  res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end('<!doctype html><meta charset="utf-8"><title>Cue and loop checks</title><p>Cue and loop checks</p>');
});
const get = (port: number, path: string) => new Promise<{status: number; type: string}>((resolve, reject) => {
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
  for (const path of ['/dist/web/loop-render.js', '/dist/web/transport-map.js', '/dist/web/perform-controls.js', '/dist/src/web-audio.js']) {
    const served = await get(address.port, path);
    assert.equal(served.status, 200, `${path} must be servable by scripts/serve.ts`);
    assert.match(served.type, /^text\/javascript/);
  }
  report.checks.push('loop renderer, transport map, controls and source are served by scripts/serve.ts');

  browser = await chromium.launch({headless: true});
  report.browser = browser.version();
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/perform-2b-checks');
  const result = await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const {RecordedSource, WebAudioClock, liveBendFrames} = await load('/dist/src/web-audio.js') as typeof import('../src/web-audio.js');
    const {TransportMap, resolveTransportGrid} = await load('/dist/web/transport-map.js') as typeof import('../web/transport-map.js');
    const {renderLoopPassage, LOOP_SEAM_SECONDS} = await load('/dist/web/loop-render.js') as typeof import('../web/loop-render.js');
    type Asset = import('../src/pack-types.js').AudioAsset;
    type Source = InstanceType<typeof RecordedSource>;
    type Map = InstanceType<typeof TransportMap>;
    const rate = 48000, bpm = 123, first = 1000, songFrames = 40 * rate, startClock = 1280, beat = 60 * rate / bpm;
    const splice = Math.round(0.01 * rate);
    const asset = {id: 'click-123', revision: 1, title: 'Click track', source_kind: 'recording', eligibility: 'fixture-only',
      rights: {allowed_uses: ['playback']}, file: {path: 'click.wav', sha256: 'c'.repeat(64), sample_rate: rate, channels: 1, frames: songFrames},
      timing: {bpm, first_downbeat_frame: first}, cues: [{id: 'in', kind: 'entry', position_quarters: 0}]} as unknown as Asset;
    const clicks = new AudioBuffer({numberOfChannels: 1, length: songFrames, sampleRate: rate});
    { const d = clicks.getChannelData(0);
      for (let k = 0; first + k * beat < songFrames - 600; k++) {
        const c = Math.round(first + k * beat);
        for (let i = 0; i < 600; i++) d[c + i] = 0.8 * Math.exp(-i / 90) * Math.cos(2 * Math.PI * 2000 * i / rate);
      } }
    const sine = new AudioBuffer({numberOfChannels: 1, length: songFrames, sampleRate: rate});
    { const d = sine.getChannelData(0); for (let i = 0; i < songFrames; i++) d[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / rate); }
    const grid = resolveTransportGrid({asset, sampleRate: rate});

    type Step = (source: Source, clock: InstanceType<typeof WebAudioClock>, now: number) => void;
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
    const mapAt = (source: Source, now: number): Map =>
      new TransportMap({sampleRate: rate, nativeFrames: songFrames, base: {clockFrame: now, nativeFrame: source.playheadNative(now)}, grid});
    const lineAtOrAfter = (map: Map, earliest: number, step: number): number => {
      let line = Math.ceil(map.beatIndexAt(map.sourceAt(earliest)) / step - 1e-9) * step;
      for (;;) { const at = map.clockAt(Math.round(map.nativeAtBeat(line))); if (at >= earliest) return at; line += step; }
    };
    interface Cue {at: number; end: number; from: number; to: number}
    interface Loop {at: number; start: number; period: number; exitAt: number; exitNative: number; unloopedAtExit: number}
    /** A quantized hot cue trigger the way the player does it: the cue point plays from the next grid line. */
    const cueTrigger = (cueNative: number, quantize: 'beat' | 'bar', into: Cue[]): Step => (source, clock, now) => {
      const map = mapAt(source, now), at = map.nextQuantum(now, quantize);
      source.scheduleSegment(clock.stamp(at), cueNative, splice);
      into.push({at, end: at + splice, from: map.sourceAt(at), to: cueNative});
    };
    /** A slip loop / roll the way the player does it: passage rendered from the native recording, exit on the shadow. */
    const loopStep = (beats: number, quantize: 'beat' | 'sub', capBeats: number, into: Loop[]): Step => (source, clock, now) => {
      const map = mapAt(source, now);
      const at = quantize === 'sub' ? lineAtOrAfter(map, now + map.leadFrames, beats) : map.nextQuantum(now, 'beat');
      const start = map.sourceAt(at), b0 = map.beatIndexAt(start);
      const period = map.nativeAtBeat(b0 + beats) - map.nativeAtBeat(b0);
      const exitNative = Math.round(map.nativeAtBeat(b0 + capBeats)), exitAt = at + exitNative - start;
      const spec = {startNative: start, periodFrames: period, frames: exitAt + splice - at + 1, seamFrames: Math.round(LOOP_SEAM_SECONDS * rate)};
      const native = source.nativeRecording.buffer;
      const [data] = renderLoopPassage([native.getChannelData(0)], spec);
      const passage = new AudioBuffer({numberOfChannels: 1, length: spec.frames, sampleRate: rate});
      passage.copyToChannel(data as Float32Array<ArrayBuffer>, 0);
      source.scheduleLoop(clock.stamp(at), {passage, startNative: start, exitAt, spliceFrames: splice});
      into.push({at, start, period, exitAt, exitNative, unloopedAtExit: map.sourceAt(exitAt)});
    };
    /** Release: the exit moves to the next grid line (every `step` beats) of the shadow. */
    const release = (step: number, loops: Loop[]): Step => (source, clock, now) => {
      const loop = loops.at(-1)!, map = mapAt(source, now);
      const at = lineAtOrAfter(map, Math.max(now + map.leadFrames, loop.at + splice + 1), step);
      source.retimeLoopExit(clock.stamp(at));
      loop.exitAt = at; loop.exitNative = loop.start + at - loop.at; loop.unloopedAtExit = map.sourceAt(at);
    };
    const onsets = (x: Float32Array, from: number, to: number): number[] => {
      const out: number[] = []; let quiet = 0;
      for (let i = Math.max(0, from); i < Math.min(to, x.length); i++) {
        if (Math.abs(x[i]!) > 0.05) { if (quiet >= 2000) out.push(i); quiet = 0; } else quiet++;
      }
      return out;
    };
    /** Distance from the nearest clock-domain grid line (every 1/div beat) of the song as started. */
    const gridError = (frame: number, div = 1): number => {
      const k = Math.round((frame - startClock) / (beat / div));
      return Math.abs(frame - (startClock + Math.round(first + k * beat / div) - first));
    };
    const maxDiff = (a: Float32Array, b: Float32Array): number => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!)); return m; };
    const sourceError = (out: Float32Array, buffer: AudioBuffer, from: number, to: number, clock0: number, native0: number): number => {
      const d = buffer.getChannelData(0); let m = 0;
      for (let f = from; f < to; f++) m = Math.max(m, Math.abs(out[f]! - d[native0 + f - clock0]!));
      return m;
    };
    const maxStep = (x: Float32Array, from: number, to: number): number => { let m = 0; for (let f = from; f < to; f++) m = Math.max(m, Math.abs(x[f + 1]! - x[f]!)); return m; };
    const metrics: Record<string, unknown> = {};
    const fails: string[] = [];
    const need = (ok: boolean, what: string): void => { if (!ok) fails.push(what); };

    // 1. Hot cue trigger: a cue on beat 20 of the song, triggered on the next bar. Onsets after the splice stay on the
    //    listener's grid within 1 ms; outside the splice the output is the native recording from the cue.
    {
      const cueNative = Math.round(first + 20 * beat), cues: Cue[] = [];
      const out = await render(clicks, 8, [[750 * 128, cueTrigger(cueNative, 'bar', cues)]]);
      const c = cues[0]!, found = onsets(out, c.end + 1, 8 * rate - 1000);
      const worst = Math.max(0, ...found.map(f => gridError(f)));
      const src = sourceError(out, clicks, c.end, 8 * rate - 1000, c.at, c.to);
      Object.assign(metrics, {cue: c, cueOnsets: found.length, cueWorstOnsetGridErrorFrames: worst, cueOutsideSpliceMaxDiff: src});
      need(found.length >= Math.floor((8 * rate - 1000 - c.end - 2600) / beat), `cue: ${found.length} onsets after the splice`);
      need(worst <= 48, `cue: onsets within 1 ms of the beat grid (worst ${worst} frames)`);
      need(src <= 1e-6, `cue: output after the splice is the native recording from the cue (worst ${src})`);
    }

    // 2. Slip loop of 2 beats with release after 5 beats (exit on the next beat of the shadow), and a forgotten 1-beat
    //    loop that auto-exits at its cap. Onsets inside and after each loop stay on the grid; the exit plays exactly
    //    where the song would have been; the engage (identical signals) leaves the output at the native samples.
    {
      const loops: Loop[] = [];
      const steps = (into: Loop[]): Array<[number, Step]> => [[750 * 128, loopStep(2, 'beat', 32, into)],
        [750 * 128 + Math.ceil(5 * beat / 128) * 128, release(1, into)], [3000 * 128, loopStep(1, 'beat', 4, into)]];
      const out = await render(clicks, 12, steps(loops));
      const again = await render(clicks, 12, steps([]));
      metrics.loopRepeatRenderMaxDiff = maxDiff(out, again);
      need(metrics.loopRepeatRenderMaxDiff === 0, 'loops render bit-identically twice');
      let worstGrid = 0, worstExit = 0, worstEngage = 0, inside = 0;
      loops.forEach((l, i) => {
        need(l.exitNative === l.unloopedAtExit, `loop ${i}: the exit lands on the shadow (${l.exitNative} vs ${l.unloopedAtExit})`);
        const found = onsets(out, l.at, l.exitAt);
        inside += found.length;
        for (const f of found) worstGrid = Math.max(worstGrid, gridError(f));
        need(found.length >= Math.floor((l.exitAt - l.at) / beat) - 1, `loop ${i}: ${found.length} onsets inside`);
        const next = loops[i + 1]?.at ?? 12 * rate - 1000;
        for (const f of onsets(out, l.exitAt + splice + 1, next)) worstGrid = Math.max(worstGrid, gridError(f));
        worstExit = Math.max(worstExit, sourceError(out, clicks, l.exitAt + splice, next, l.exitAt, l.exitNative));
        worstEngage = Math.max(worstEngage, sourceError(out, clicks, l.at, l.at + splice, l.at, l.start));
        // Inside the loop each repetition replays the loop start: frame k of repetition j is native[start + k].
        for (let j = 1; j < 3; j++) {
          const r0 = l.at + Math.round(j * l.period);
          worstExit = Math.max(worstExit, sourceError(out, clicks, r0, r0 + 2000, r0, l.start));
        }
      });
      Object.assign(metrics, {loops, loopOnsetsInside: inside, loopWorstOnsetGridErrorFrames: worstGrid,
        loopWorstOnsetGridErrorMs: 1000 * worstGrid / rate, loopAfterExitAndRepeatMaxDiff: worstExit, loopEngageMaxDiff: worstEngage});
      need(worstGrid <= 48, `loop: onsets inside and after the loops within 1 ms of the grid (worst ${worstGrid} frames)`);
      need(worstExit <= 1e-6, `loop: repetitions and the post-exit output are the native samples (worst ${worstExit})`);
      need(worstEngage <= 1e-6, `loop: the equal-gain engage over identical samples stays at the native samples (worst ${worstEngage})`);
      { const d = loops[0]!.exitNative - loops[0]!.start, k = Math.round(d / beat);
        need((k === 5 || k === 6) && Math.abs(d - k * beat) <= 1, `release after ~5 beats exits on the next whole-beat line (${d / beat} beats)`); }
      need(Math.abs((loops[1]!.exitNative - loops[1]!.start) - 4 * beat) <= 1, 'the forgotten loop auto-exits at its cap');
    }

    // 3. Beat roll 1/4 beat (engaged on a beat line, which is also a quarter-beat line, so a click repeats): repeats every quarter beat on the 1/4-beat grid, released on the next quarter-beat line.
    {
      const loops: Loop[] = [];
      const out = await render(clicks, 8, [[750 * 128, loopStep(0.25, 'beat', 4, loops)], [750 * 128 + Math.ceil(1.6 * beat / 128) * 128, release(0.25, loops)]]);
      const r = loops[0]!, found = onsets(out, r.at, r.exitAt);
      const worst = Math.max(0, ...found.map(f => gridError(f, 4)));
      const after = onsets(out, r.exitAt + splice + 1, 8 * rate - 1000);
      const worstAfter = Math.max(0, ...after.map(f => gridError(f, 4)));
      const exitDiff = sourceError(out, clicks, r.exitAt + splice, 8 * rate - 1000, r.exitAt, r.exitNative);
      Object.assign(metrics, {roll: r, rollOnsets: found.length, rollWorstOnsetGridErrorFrames: worst, rollAfterWorstGridErrorFrames: worstAfter, rollAfterExitMaxDiff: exitDiff});
      need(r.exitNative === r.unloopedAtExit, 'roll: exit on the shadow');
      need(found.length >= Math.floor((r.exitAt - r.at) / (beat / 4)) - 1, `roll: ${found.length} onsets, one per quarter beat`);
      need(worst <= 48, `roll: onsets within 1 ms of the quarter-beat grid (worst ${worst} frames)`);
      need(worstAfter <= 48 && exitDiff <= 1e-6, `roll: after release the song resumes on its grid (worst ${worstAfter}, diff ${exitDiff})`);
      need(r.exitAt - r.at < 4 * beat, 'roll released before its 1-bar cap');
    }

    // 4. Splice continuity on a sine: the loop seams, the engage and the exit are never hard cuts.
    {
      const loops: Loop[] = [];
      const out = await render(sine, 6, [[750 * 128, loopStep(1, 'beat', 4, loops)]]);
      const l = loops[0]!, natural = 0.5 * 2 * Math.PI * 440 / rate;
      const step = maxStep(out, l.at - 2, l.exitAt + splice + 2);
      let peak = 0; for (let f = l.at; f < l.exitAt + splice; f++) peak = Math.max(peak, Math.abs(out[f]!));
      const d = sine.getChannelData(0), hardCut = Math.abs(d[l.start]! - d[l.start + Math.round(l.period) - 1]!);
      Object.assign(metrics, {sineLoopMaxStep: step, sineNaturalMaxStep: natural, sineLoopHardWrapStepWouldBe: hardCut, sineLoopPeak: peak});
      need(step <= 2 * natural, `loop seams/engage/exit discontinuity bounded: max step ${step} <= 2x natural ${natural}`);
      need(peak <= 0.5 * Math.SQRT2 + 1e-3, `loop peak ${peak} <= sqrt(2) x the source amplitude`);
    }

    // 5. Live nudge: a 10 ms dyadic bend; afterwards the output is the native recording 10 ms further on, sample exact.
    {
      const offset = Math.round(0.01 * rate), bend = liveBendFrames(offset), at = 750 * 128;
      const out = await render(clicks, 6, [[at - 4096, (source, clock) => { source.scheduleBend(clock.stamp(at), offset, bend); }]]);
      const native0 = first + at - startClock;
      const after = sourceError(out, clicks, at + bend, 6 * rate - 1000, at + bend, native0 + bend + offset);
      const before = sourceError(out, clicks, startClock, at, startClock, first);
      const found = onsets(out, at + bend + 1, 6 * rate - 1000);
      const worst = Math.max(0, ...found.map(f => Math.abs(gridError(f + offset))));
      Object.assign(metrics, {liveNudgeBendFrames: bend, liveNudgeRate: 1 + offset / bend, liveNudgeAfterMaxDiff: after, liveNudgeBeforeMaxDiff: before, liveNudgeShiftedGridWorstFrames: worst});
      need(before <= 1e-6, 'live nudge: untouched before the bend');
      need(after <= 1e-6, `live nudge: after the bend the output is the native recording shifted by the offset (worst ${after})`);
      need(worst <= 48, 'live nudge: onsets sit 10 ms ahead of the original grid');
    }
    return {metrics, fails};
  });
  Object.assign(report.metrics, result.metrics);
  assert.deepEqual(result.fails, [], result.fails.join('\n'));
  const m = result.metrics as Record<string, number>;
  report.checks.push(`cue trigger: onsets within ${(1000 * m.cueWorstOnsetGridErrorFrames! / 48000).toFixed(3)} ms of the grid; post-splice output equals the native recording from the cue`);
  report.checks.push(`slip loops: exits on the shadow; onsets inside/after within ${m.loopWorstOnsetGridErrorMs!.toFixed(3)} ms; repetitions and post-exit output native (max diff ${m.loopAfterExitAndRepeatMaxDiff}); repeat render bit-identical`);
  report.checks.push(`beat roll 1/4: ${m.rollOnsets} onsets within ${(1000 * m.rollWorstOnsetGridErrorFrames! / 48000).toFixed(3)} ms of the quarter-beat grid; released on a quarter-beat line`);
  report.checks.push(`sine loop max step ${m.sineLoopMaxStep!.toFixed(4)} vs a hard wrap's ${m.sineLoopHardWrapStepWouldBe!.toFixed(4)} (bound 2x natural slope)`);
  report.checks.push(`live nudge: ${m.liveNudgeBendFrames}-frame bend at rate ${m.liveNudgeRate}; afterwards native shifted by 10 ms (max diff ${m.liveNudgeAfterMaxDiff})`);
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
