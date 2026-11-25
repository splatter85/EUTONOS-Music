/**
 * EMF-S22 increment 3a: limiter core, worklet processor, seeded generators and FxRack caps.
 * Node only: the limiter and generators are pure; the rack runs on a scheduling double that
 * records AudioParam events (no PCM rendering, browser, device or listening claim). Real
 * rendering through the worklet is measured by scripts/fx-browser-check.ts in Chromium.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {analyzeAudio, TRUE_PEAK_PHASES} from '../src/audio-analysis.js';
import {LIMITER_TRUE_PEAK_PHASES, TRUE_PEAK_LIMITER, TruePeakLimiter, limitClip, limiterLatencyFrames,
  truePeakLinear} from '../web/true-peak-limiter.js';
import {createTruePeakProcessor, type LimiterMessage} from '../web/true-peak-worklet.js';
import {FX_SOURCE_LIMITS, barFrames, renderImpact, renderNoiseRiser, renderReverbImpulse, seededNoise} from '../web/fx-sources.js';
import {FX_RACK_LIMITS, FxRack, echoTailFrames, type LimiterLoad, type RackResult} from '../web/fx-rack.js';

const RATE = 48_000;
const dbtp = (channels: readonly Float32Array[], rate = RATE): number => analyzeAudio({sample_rate: rate,
  channels: channels.length, frames: channels[0]!.length, format: 'float32',
  samples: channels.map(c => Float64Array.from(c)), positive_rail: 1, negative_rail: -1}).true_peak.dbtp ?? -Infinity;
const stereo = (frames: number, f: (i: number) => number): Float32Array[] => {
  const a = new Float32Array(frames), b = new Float32Array(frames);
  for (let i = 0; i < frames; i++) { a[i] = f(i); b[i] = f(i); }
  return [a, b];
};
const bytes = (channels: readonly Float32Array[]): Buffer => Buffer.concat(channels.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));

test('limiter uses exactly the BS.1770 phases exported by the offline analyser', () => {
  assert.deepEqual(LIMITER_TRUE_PEAK_PHASES.map(p => [...p]), TRUE_PEAK_PHASES.map(p => [...p]));
  assert.equal(TRUE_PEAK_LIMITER.ceilingDbtp, -1);
});

test('latency is about 1.5 ms (72 frames at 48 kHz, 66 at 44.1 kHz)', () => {
  assert.equal(limiterLatencyFrames(48_000), 72);
  assert.equal(limiterLatencyFrames(44_100), 66);
  assert.equal(new TruePeakLimiter(48_000, 2).latencyFrames, 72);
});

test('hostile inputs stay at or below -1 dBTP + 0.05 on an independent meter', () => {
  let state = 7;
  const noise = (): number => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return state / 2 ** 32 * 2 - 1; };
  const n = RATE;
  const cases: Record<string, Float32Array[]> = {
    fullScaleSquare: stereo(n, i => Math.floor(i / 55) % 2 ? 1 : -1),
    nyquistSquare: stereo(n, i => i % 2 ? 1 : -1),
    interSampleOver: stereo(n, i => Math.sin(2 * Math.PI * (i / 4) + Math.PI / 4)),
    interSampleOverPattern: stereo(n, i => [1, -1, 1, 1, -1, -1][i % 6]!),
    hotNoise: stereo(n, () => 2 * noise()),
    burstAfterQuiet: stereo(n, i => i > 24_000 && i < 24_400 ? (i % 3 ? 1 : -1) : 0.05 * Math.sin(i / 9)),
    gatedOvers: stereo(n, i => Math.floor(i / 2400) % 2 ? (i % 4 < 2 ? 1 : -1) : 0.02 * Math.sin(i / 5)),
    oneSidedOver: [new Float32Array(n).map((_, i) => Math.sin(2 * Math.PI * 11_025 * i / RATE + 0.3)), new Float32Array(n)],
  };
  for (const [name, input] of Object.entries(cases)) {
    assert.ok(dbtp(input) > -1, `${name} must start above the ceiling`);
    const {output} = limitClip(input, RATE);
    const measured = dbtp(output);
    assert.ok(measured <= -1 + 0.05, `${name}: ${measured} dBTP`);
  }
  const at441 = stereo(44_100, i => Math.floor(i / 50) % 2 ? 1 : -1);
  assert.ok(dbtp(limitClip(at441, 44_100).output, 44_100) <= -0.95);
});

test('non-finite samples are replaced by silence and never poison the gain state', () => {
  const input = stereo(4800, i => i === 100 ? NaN : i === 200 ? Infinity : 0.25 * Math.sin(i / 10));
  const {output, stats} = limitClip(input, RATE);
  assert.ok(output.every(c => c.every(Number.isFinite)));
  assert.equal(stats.nonFiniteSamples, 4);
  assert.equal(output[0]![300], input[0]![300]);
});

test('below the ceiling output equals input delayed by the lookahead, with no makeup gain', () => {
  const frames = 20_000;
  const input = stereo(frames, i => 0.5 * Math.sin(i / 13) + 0.3 * Math.sin(i / 3.1));
  assert.ok(dbtp(input) < -1.5);
  const limiter = new TruePeakLimiter(RATE, 2), out = [new Float32Array(frames), new Float32Array(frames)];
  limiter.process(input, out, frames);
  const d = limiter.latencyFrames;
  for (let ch = 0; ch < 2; ch++) for (let i = 0; i < frames; i++) {
    const expected = i < d ? 0 : input[ch]![i - d]!;
    assert.ok(Math.abs(out[ch]![i]! - expected) <= 1e-6, `ch${ch} frame ${i}`);
  }
  assert.equal(limiter.stats().minGain, 1);
  // Quiet material is never raised.
  const quiet = stereo(4800, i => 0.01 * Math.sin(i / 7));
  assert.ok(Math.abs(dbtp(limitClip(quiet, RATE).output) - dbtp(quiet)) < 1e-9);
});

test('limiter output is deterministic and independent of block size', () => {
  const input = stereo(9600, i => 1.6 * Math.sin(i / 4.3) * Math.sin(i / 900));
  const whole = limitClip(input, RATE).output;
  assert.ok(bytes(whole).equals(bytes(limitClip(input, RATE).output)));
  const limiter = new TruePeakLimiter(RATE, 2), d = limiter.latencyFrames, total = 9600 + d;
  const padded = input.map(c => { const p = new Float32Array(total); p.set(c); return p; });
  const out = [new Float32Array(total), new Float32Array(total)];
  for (let at = 0; at < total; at += 128) {
    const n = Math.min(128, total - at);
    limiter.process(padded.map(c => c.subarray(at, at + n)), out.map(c => c.subarray(at, at + n)), n);
  }
  assert.ok(bytes(out.map(c => c.slice(d))).equals(bytes(whole)));
  assert.equal(truePeakLinear([new Float32Array([0, 0])]), 0);
});

class FakePort { readonly sent: unknown[] = []; onmessage: ((e: MessageEvent) => void) | null = null; postMessage(m: unknown): void { this.sent.push(m); } }
class FakeProcessorBase { readonly port = new FakePort() as unknown as MessagePort; constructor(_options?: AudioWorkletNodeOptions) {} }

test('worklet processor reports ready and limits; a core failure is reported and passes the dry signal', () => {
  const Processor = createTruePeakProcessor(FakeProcessorBase, RATE);
  const ok = new Processor({processorOptions: {channels: 2}});
  const sent = (ok.port as unknown as FakePort).sent as LimiterMessage[];
  assert.deepEqual(sent[0], {type: 'ready', latencyFrames: 72, sampleRate: RATE, channels: 2});
  const input = stereo(128, () => 1), output = [new Float32Array(128), new Float32Array(128)];
  for (let i = 0; i < 40; i++) assert.equal(ok.process([input], [output]), true);
  assert.ok(output[0]!.every(v => v <= 0.8913 + 1e-6));
  // The disconnected-input case (no channels) is silence, not a throw.
  assert.equal(ok.process([[]], [output]), true);

  const bad = new Processor({processorOptions: {channels: 99}});
  const badSent = (bad.port as unknown as FakePort).sent as LimiterMessage[];
  assert.equal(badSent[0]!.type, 'error');
  const dry = stereo(128, i => i / 256), wet = [new Float32Array(128), new Float32Array(128)];
  assert.equal(bad.process([dry], [wet]), true);
  assert.ok(bytes(wet).equals(bytes(dry)));
});

test('seeded generators reproduce bytes and respect their caps', () => {
  const a = renderNoiseRiser({sampleRate: RATE, bpm: 128, bars: 4, seed: 42});
  const b = renderNoiseRiser({sampleRate: RATE, bpm: 128, bars: 4, seed: 42});
  const c = renderNoiseRiser({sampleRate: RATE, bpm: 128, bars: 4, seed: 43});
  assert.ok(bytes(a.channels).equals(bytes(b.channels)));
  assert.ok(!bytes(a.channels).equals(bytes(c.channels)));
  assert.equal(a.frames, barFrames(128, RATE, 4));
  assert.equal(a.frames, Math.round(4 * 4 * 60 / 128 * RATE));
  assert.ok(dbtp(a.channels as Float32Array[]) <= -12 + 1e-6, `riser ${dbtp(a.channels as Float32Array[])}`);
  assert.equal(a.channels[0]!.at(-1), 0); // raised-cosine end on the downbeat, not a cut
  for (const bars of [2, 8] as const) assert.equal(renderNoiseRiser({sampleRate: RATE, bpm: 174, bars, seed: 1}).frames, barFrames(174, RATE, bars));
  // Energy rises toward the downbeat.
  const rms = (x: Float32Array, from: number, to: number): number => Math.sqrt(x.subarray(from, to).reduce((s, v) => s + v * v, 0) / (to - from));
  assert.ok(rms(a.channels[0]!, a.frames - 4800, a.frames - 480) > 4 * rms(a.channels[0]!, 0, 4800));

  const i1 = renderImpact({sampleRate: RATE, seed: 9}), i2 = renderImpact({sampleRate: RATE, seed: 9});
  assert.ok(bytes(i1.channels).equals(bytes(i2.channels)));
  assert.ok(dbtp(i1.channels as Float32Array[]) <= -9 + 1e-6);
  assert.ok(i1.frames <= 2 * RATE);
  assert.ok(Math.abs(i1.channels[0]![0]!) < 0.01, 'impact starts with an attack ramp');
  assert.equal(i1.channels[0]!.at(-1), 0);

  const r1 = renderReverbImpulse({sampleRate: RATE, seed: 5, seconds: 4}), r2 = renderReverbImpulse({sampleRate: RATE, seed: 5, seconds: 4});
  assert.ok(bytes(r1.channels).equals(bytes(r2.channels)));
  assert.ok(r1.frames <= 4 * RATE);
  assert.ok(!bytes([r1.channels[0]!]).equals(bytes([r1.channels[1]!])), 'stereo IR is decorrelated');

  const prng = seededNoise(1), again = seededNoise(1);
  for (let i = 0; i < 100; i++) assert.equal(prng(), again());
  assert.throws(() => renderNoiseRiser({sampleRate: RATE, bpm: 128, bars: 3 as 2, seed: 1}), RangeError);
  assert.throws(() => renderNoiseRiser({sampleRate: RATE, bpm: 128, bars: 2, seed: 1, peakDbfs: -6}), RangeError);
  assert.throws(() => renderImpact({sampleRate: RATE, seed: 1, seconds: 3}), RangeError);
  assert.throws(() => renderImpact({sampleRate: RATE, seed: 1, peakDbfs: -3}), RangeError);
  assert.throws(() => renderReverbImpulse({sampleRate: RATE, seed: 1, seconds: 5}), RangeError);
  assert.throws(() => seededNoise(-1), RangeError);
  assert.equal(FX_SOURCE_LIMITS.riserMaxPeakDbfs, -12);
});

// ---- Scheduling double ---------------------------------------------------------------------
type Event = {kind: 'set' | 'linear' | 'exponential'; value: number; time: number};
class Param {
  value = 0;
  events: Event[] = [];
  failNext = false;
  private push(kind: Event['kind'], value: number, time: number): this {
    if (this.failNext) { this.failNext = false; throw new Error('Injected native failure'); }
    assert.ok(Number.isFinite(value) && Number.isFinite(time) && time >= 0);
    this.events.push({kind, value, time}); return this;
  }
  setValueAtTime(v: number, t: number): this { return this.push('set', v, t); }
  linearRampToValueAtTime(v: number, t: number): this { return this.push('linear', v, t); }
  exponentialRampToValueAtTime(v: number, t: number): this { return this.push('exponential', v, t); }
  cancelScheduledValues(t: number): this { this.events = this.events.filter(e => e.time < t); return this; }
  at(time: number): number {
    let previous = {time: 0, value: this.value};
    for (const e of [...this.events].sort((a, b) => a.time - b.time)) {
      if (e.time > time) {
        if (e.kind === 'set') return previous.value;
        const f = Math.max(0, (time - previous.time) / (e.time - previous.time));
        return e.kind === 'exponential' ? previous.value * (e.value / previous.value) ** f : previous.value + (e.value - previous.value) * f;
      }
      previous = e;
    }
    return previous.value;
  }
}
class Node0 {
  readonly out = new Set<unknown>();
  constructor(readonly context: Ctx) {}
  connect(target: unknown): unknown { this.out.add(target); return target; }
  disconnect(target?: unknown): void { if (target === undefined) this.out.clear(); else this.out.delete(target); }
}
class Gain extends Node0 { readonly gain = new Param(); }
class Delay extends Node0 { readonly delayTime = new Param(); }
class Biquad extends Node0 { type = 'lowpass'; readonly frequency = new Param(); readonly Q = new Param(); readonly gain = new Param(); }
class Convolver extends Node0 { buffer: unknown = null; normalize = true; }
class BufferSource extends Node0 {
  buffer: {length: number} | null = null; startedAt: number | null = null; stoppedAt: number | null = null;
  onended: (() => void) | null = null;
  start(t = 0): void { this.startedAt = t; }
  stop(t = 0): void { this.stoppedAt = t; }
}
class Ctx {
  currentTime = 0;
  readonly gains: Gain[] = []; readonly delays: Delay[] = []; readonly sources: BufferSource[] = [];
  readonly biquads: Biquad[] = []; readonly convolvers: Convolver[] = [];
  constructor(readonly sampleRate = RATE) {}
  createGain(): Gain { const g = new Gain(this); this.gains.push(g); return g; }
  createDelay(): Delay { const d = new Delay(this); this.delays.push(d); return d; }
  createBiquadFilter(): Biquad { const b = new Biquad(this); this.biquads.push(b); return b; }
  createConvolver(): Convolver { const c = new Convolver(this); this.convolvers.push(c); return c; }
  createBuffer(channels: number, length: number, sampleRate: number) {
    return {numberOfChannels: channels, length, sampleRate, copyToChannel: () => undefined};
  }
  createBufferSource(): BufferSource { const s = new BufferSource(this); this.sources.push(s); return s; }
}
const ctxOf = (ctx: Ctx): BaseAudioContext => ctx as unknown as BaseAudioContext;
const nodeOf = (n: Node0): AudioNode => n as unknown as AudioNode;

async function readyRack(options: {failing?: (fail: (reason: string) => void) => void} = {}) {
  const ctx = new Ctx(), destination = new Node0(ctx), limiter = new Node0(ctx);
  const load: LimiterLoad = {status: 'ready', node: nodeOf(limiter), latencyFrames: 72,
    onFailure: listener => options.failing?.(listener)};
  const rack = await FxRack.create(ctxOf(ctx), nodeOf(destination), {loadLimiter: async () => load});
  const tap = new Node0(ctx);
  assert.deepEqual(rack.connectSource('deck-a', nodeOf(tap)), {status: 'connected'});
  // The per-source send gains are the two gains connected from the tap.
  const [echoSend, reverbSend] = [...tap.out] as Gain[];
  return {ctx, rack, tap, limiter, destination, echoSend: echoSend!, reverbSend: reverbSend!};
}
const prepared = (result: RackResult) => { assert.equal(result.status, 'prepared', JSON.stringify(result)); return result as Extract<RackResult, {status: 'prepared'}>; };
const refused = (result: unknown, reason: string): void => {
  assert.equal((result as {status: string}).status, 'refused');
  assert.equal((result as {reason: string}).reason, reason, JSON.stringify(result));
};

test('worklet load failure leaves the rack disabled and the dry path unchanged', async () => {
  for (const loadLimiter of [async (): Promise<LimiterLoad> => ({status: 'failed', reason: 'addModule rejected'}),
    async (): Promise<LimiterLoad> => { throw new Error('loader threw'); }]) {
    const ctx = new Ctx(), destination = new Node0(ctx);
    const rack = await FxRack.create(ctxOf(ctx), nodeOf(destination), {loadLimiter});
    assert.equal(rack.enabled, false);
    assert.match(rack.disabledReason ?? '', /addModule|loader threw/);
    assert.equal(rack.latencyFrames, 0);
    assert.ok((rack.input as unknown as Node0).out.has(rack.output), 'preMaster connects straight to output');
    assert.ok((rack.output as unknown as Node0).out.has(destination));
    const tap = new Node0(ctx);
    refused(rack.connectSource('deck-a', nodeOf(tap)), 'rack-disabled');
    refused(rack.echoThrow({source: 'deck-a', owner: 'you', atFrame: 48_000, beats: 2, bpm: 120, delayBeats: 0.5}), 'rack-disabled');
    refused(rack.riser({owner: 'you', bpm: 120, bars: 2, endFrame: 480_000, seed: 1}), 'rack-disabled');
    refused(rack.impact({owner: 'you', atFrame: 48_000, seed: 1}), 'rack-disabled');
    refused(rack.fxOff(), 'rack-disabled');
    assert.equal(ctx.sources.length, 0);
  }
});

test('a runtime limiter failure disables the rack and bypasses to the dry path', async () => {
  let fail: ((reason: string) => void) | null = null;
  const {rack, limiter} = await readyRack({failing: f => { fail = f; }});
  assert.equal(rack.enabled, true);
  assert.ok((rack.input as unknown as Node0).out.has(limiter));
  fail!('processorerror');
  assert.equal(rack.enabled, false);
  assert.ok((rack.input as unknown as Node0).out.has(rack.output));
  assert.ok(!(rack.input as unknown as Node0).out.has(limiter));
  refused(rack.impact({owner: 'you', atFrame: 48_000, seed: 1}), 'rack-disabled');
});

test('echo throw: delay equals the beat fraction within one frame and the send closes at N beats', async () => {
  const {ctx, rack, echoSend} = await readyRack();
  const bpm = 128, delayBeats = 0.75, beats = 4, atFrame = 96_000;
  const result = prepared(rack.echoThrow({source: 'deck-a', owner: 'you', atFrame, beats, bpm, delayBeats, feedback: 0.4, wet: 0.5}));
  const delay = ctx.delays[0]!;
  const delayFrames = delay.delayTime.at(atFrame / RATE + 0.001) * RATE;
  assert.ok(Math.abs(delayFrames - delayBeats * 60 / bpm * RATE) <= 1, `delay ${delayFrames}`);
  assert.equal(result.closeFrame - atFrame, Math.round(beats * 60 / bpm * RATE));
  const p = echoSend.gain;
  assert.equal(p.at((atFrame - 1) / RATE), 0);
  assert.equal(p.at((atFrame + 1000) / RATE), 1);
  assert.equal(p.at((result.closeFrame - 241) / RATE), 1);
  assert.equal(p.at(result.closeFrame / RATE), 0);
  assert.equal(p.at((result.closeFrame + 48_000) / RATE), 0);
  // Wet return: <= 0.5, closed by endFrame, tail = 80 dB decay within 8 s.
  const wet = ctx.gains.find(g => g.gain.events.some(e => e.value === 0.5))!;
  assert.equal(wet.gain.at((atFrame + 1000) / RATE), 0.5);
  assert.equal(wet.gain.at(result.endFrame / RATE), 0);
  assert.equal(result.endFrame - result.closeFrame, echoTailFrames(Math.round(delayFrames), 0.4, RATE));
  assert.ok(result.endFrame - result.closeFrame <= 8 * RATE);
  // Feedback is zeroed once the wet return is silent.
  const feedback = ctx.gains.find(g => g.gain.events.some(e => e.value === 0.4))!;
  assert.equal(feedback.gain.at(result.endFrame / RATE), 0);
  assert.equal(rack.owner('echo'), 'you');
});

test('echo tail is capped at 8 s with the sends force-closed', async () => {
  const {ctx, rack, echoSend} = await readyRack();
  const r = prepared(rack.echoThrow({source: 'deck-a', owner: 'dj', atFrame: 48_000, beats: 8, bpm: 120, delayBeats: 4, feedback: 0.45, wet: 0.5}));
  assert.equal(r.detail?.delayFrames, 2 * RATE);
  assert.equal(r.endFrame - r.closeFrame, 8 * RATE);
  assert.equal(echoSend.gain.at(r.closeFrame / RATE), 0);
  const wet = ctx.gains.find(g => g.gain.events.some(e => e.value === 0.5))!;
  assert.equal(wet.gain.at(r.endFrame / RATE), 0);
  assert.equal(wet.gain.at((r.endFrame + RATE) / RATE), 0);
  assert.equal(rack.owner('echo'), 'dj');
  // The bus is busy until its tail ends.
  refused(rack.echoThrow({source: 'deck-a', owner: 'dj', atFrame: r.endFrame - 1, beats: 1, bpm: 120, delayBeats: 1}), 'busy');
  prepared(rack.echoThrow({source: 'deck-a', owner: 'dj', atFrame: r.endFrame, beats: 1, bpm: 120, delayBeats: 1}));
});

test('caps are enforced and refusals are returned as values', async () => {
  const {ctx, rack} = await readyRack();
  const base = {source: 'deck-a', owner: 'you' as const, atFrame: 48_000, beats: 2, bpm: 120, delayBeats: 0.5};
  refused(rack.echoThrow({...base, feedback: 0.46}), 'over-cap');
  refused(rack.echoThrow({...base, wet: 0.51}), 'over-cap');
  refused(rack.echoThrow({...base, beats: 9}), 'over-cap');
  refused(rack.echoThrow({...base, beats: 0}), 'over-cap');
  refused(rack.echoThrow({...base, beats: 1.5}), 'over-cap');
  refused(rack.echoThrow({...base, delayBeats: 8}), 'over-cap'); // 4 s > 2 s
  refused(rack.echoThrow({...base, delayBeats: 0.001}), 'over-cap'); // < 128 frames
  refused(rack.echoThrow({...base, delayBeats: -1}), 'invalid');
  refused(rack.echoThrow({...base, bpm: Number.NaN}), 'invalid');
  refused(rack.echoThrow({...base, source: 'deck-z'}), 'unknown-source');
  refused(rack.echoThrow({...base, atFrame: 100}), 'too-soon');
  refused(rack.echoThrow({...base, atFrame: 1.5}), 'invalid');
  refused(rack.echoThrow({...base, owner: 'engine' as 'dj'}), 'invalid');
  refused(rack.echoThrow(null as unknown as typeof base), 'invalid');
  refused(rack.reverbThrow({source: 'deck-a', owner: 'you', atFrame: 48_000, beats: 2, bpm: 120, wet: 0.7}), 'over-cap');
  refused(rack.riser({owner: 'you', bpm: 120, bars: 3, endFrame: 960_000, seed: 1}), 'over-cap');
  refused(rack.riser({owner: 'you', bpm: 120, bars: 2, endFrame: 960_000, seed: 1, peakDbfs: -11}), 'over-cap');
  refused(rack.riser({owner: 'you', bpm: 120, bars: 8, endFrame: 48_000, seed: 1}), 'too-soon');
  refused(rack.impact({owner: 'you', atFrame: 48_000, seed: 1, seconds: 2.5}), 'over-cap');
  refused(rack.impact({owner: 'you', atFrame: 48_000, seed: 1, peakDbfs: -8}), 'over-cap');
  refused(rack.connectSource('Deck A!', nodeOf(new Node0(ctx))), 'invalid');
  refused(rack.connectSource('deck-a', nodeOf(new Node0(ctx))), 'invalid');
  for (const id of ['b', 'c', 'd']) assert.equal(rack.connectSource(id, nodeOf(new Node0(ctx))).status, 'connected');
  refused(rack.connectSource('e', nodeOf(new Node0(ctx))), 'over-cap');
  refused(rack.connectSource('f', nodeOf(new Node0(new Ctx()))), 'over-cap');
  assert.equal(ctx.sources.length, 0, 'no refused one-shot was scheduled');
  assert.equal(FX_RACK_LIMITS.trimDb, -3);
  const trim = ctx.gains.find(g => Math.abs(g.gain.value - 10 ** (-3 / 20)) < 1e-12);
  assert.ok(trim, 'rack trim is -3 dB');
});

test('risers: peak <= -12 dBFS, end on the downbeat, at most one per 8 bars', async () => {
  const {ctx, rack} = await readyRack();
  const bpm = 125, eightBars = barFrames(bpm, RATE, 8), endFrame = 2 * eightBars;
  const r = prepared(rack.riser({owner: 'dj', bpm, bars: 4, endFrame, seed: 3}));
  assert.equal(r.atFrame, endFrame - barFrames(bpm, RATE, 4));
  assert.ok((r.detail?.truePeak ?? 1) <= 10 ** (-12 / 20));
  const source = ctx.sources[0]!;
  assert.equal(source.startedAt, r.atFrame / RATE);
  assert.equal(source.buffer?.length, barFrames(bpm, RATE, 4));
  refused(rack.riser({owner: 'dj', bpm, bars: 2, endFrame: endFrame + barFrames(bpm, RATE, 4), seed: 4}), 'rate-cap');
  prepared(rack.riser({owner: 'dj', bpm, bars: 2, endFrame: endFrame + eightBars + barFrames(bpm, RATE, 2), seed: 4}));
});

test('impacts: peak <= -9 dBFS and <= 2 s', async () => {
  const {ctx, rack} = await readyRack();
  const r = prepared(rack.impact({owner: 'you', atFrame: 96_000, seed: 2, seconds: 2}));
  assert.equal(r.endFrame - r.atFrame, 2 * RATE);
  assert.ok((r.detail?.truePeak ?? 1) <= 10 ** (-9 / 20));
  assert.equal(ctx.sources[0]!.startedAt, 2);
  refused(rack.impact({owner: 'you', atFrame: 96_001, seed: 2}), 'busy');
});

test('manual one-shots lease their slot; dj is refused until the lease ends or is handed back', async () => {
  const {ctx, rack} = await readyRack();
  const r = prepared(rack.impact({owner: 'you', atFrame: 48_000, seed: 2, seconds: 1}));
  assert.equal(rack.owner('impact'), 'you');
  refused(rack.impact({owner: 'dj', atFrame: r.endFrame + 4800, seed: 3}), 'manual-owned');
  ctx.currentTime = r.endFrame / RATE;
  assert.equal(rack.owner('impact'), 'dj', 'the lease returns automatically at its end frame');
  prepared(rack.impact({owner: 'dj', atFrame: r.endFrame + 4800, seed: 3}));
  const throwResult = prepared(rack.reverbThrow({source: 'deck-a', owner: 'you', atFrame: r.endFrame + 4800, beats: 1, bpm: 120}));
  assert.equal(rack.owner('reverb'), 'you');
  assert.ok(throwResult.endFrame - throwResult.closeFrame <= 4 * RATE);
  rack.handBack('reverb');
  assert.equal(rack.owner('reverb'), 'dj');
  assert.equal(rack.snapshot().owners.reverb, 'dj');
});

test('FX off closes every send and fades every wet return within 50 ms; actions are refused until on', async () => {
  const {ctx, rack, echoSend, reverbSend} = await readyRack();
  const echo = prepared(rack.echoThrow({source: 'deck-a', owner: 'you', atFrame: 48_000, beats: 8, bpm: 120, delayBeats: 0.5, wet: 0.5}));
  prepared(rack.reverbThrow({source: 'deck-a', owner: 'dj', atFrame: 48_000, beats: 8, bpm: 120, wet: 0.4}));
  prepared(rack.impact({owner: 'you', atFrame: 60_000, seed: 1}));
  ctx.currentTime = 1.5;
  assert.equal(echoSend.gain.at(1.5), 1);
  const off = rack.fxOff();
  assert.equal(off.status, 'off');
  const by = 1.5 + FX_RACK_LIMITS.offFadeSeconds;
  for (const g of ctx.gains) {
    const isWetOrSend = g === echoSend || g === reverbSend || g.gain.events.some(e => e.value === 0.5 || e.value === 0.4);
    if (isWetOrSend) assert.equal(g.gain.at(by), 0, 'closed within 50 ms');
  }
  assert.ok(echoSend.gain.at(1.5 + 0.005) > 0, 'a ramp, not a hard cut');
  assert.ok(ctx.sources.every(s => s.stoppedAt !== null && s.stoppedAt <= by));
  assert.ok(echo.endFrame > by * RATE, 'off happened mid-throw');
  refused(rack.impact({owner: 'you', atFrame: 200_000, seed: 1}), 'fx-off');
  assert.equal(rack.owner('echo'), 'dj', 'FX off returns leases');
  assert.equal(rack.fxOn().status, 'on');
  // The cancelled throw does not resume after FX on.
  assert.equal(echoSend.gain.at(3), 0);
  prepared(rack.impact({owner: 'you', atFrame: 200_000, seed: 1}));
});

test('a native scheduling failure is a refusal, rolls back and leaves the rack usable', async () => {
  const {ctx, rack, echoSend} = await readyRack();
  ctx.delays[0]!.delayTime.failNext = true;
  refused(rack.echoThrow({source: 'deck-a', owner: 'you', atFrame: 48_000, beats: 2, bpm: 120, delayBeats: 0.5}), 'native-failure');
  assert.equal(echoSend.gain.at(1.2), 0);
  assert.equal(rack.owner('echo'), 'dj');
  prepared(rack.echoThrow({source: 'deck-a', owner: 'you', atFrame: 48_000, beats: 2, bpm: 120, delayBeats: 0.5}));
  rack.release();
  refused(rack.impact({owner: 'you', atFrame: 200_000, seed: 1}), 'rack-disabled');
});

test('no rack junction sums more than two connections (Chromium sums inputs in an unspecified order)', async () => {
  const {ctx, rack} = await readyRack();
  for (const id of ['b', 'c', 'd']) assert.equal(rack.connectSource(id, nodeOf(new Node0(ctx))).status, 'connected');
  const incoming = new Map<unknown, number>();
  for (const node of [...ctx.gains, ...ctx.delays, ...ctx.biquads, ...ctx.convolvers]) {
    for (const target of node.out) incoming.set(target, (incoming.get(target) ?? 0) + 1);
  }
  const worst = Math.max(...[...incoming.entries()].filter(([target]) => target !== rack.input).map(([, n]) => n));
  assert.ok(worst <= 2, `a junction receives ${worst} connections`);
  // preMaster (rack.input) gets exactly one rack connection (the trim); dry decks join it in 3b.
  assert.equal(incoming.get(rack.input), 1);
});
