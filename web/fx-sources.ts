/**
 * EMF-S22 increment 3a: seeded, deterministic effect generators. No audio asset files: every
 * buffer is computed from (seed, parameters). The same inputs reproduce the same bytes in the
 * same JavaScript engine (Math.tan/exp are engine-provided, so cross-engine byte identity is not
 * claimed). Peaks are normalised by the limiter's BS.1770 true-peak estimate.
 * Pure functions: invalid input throws RangeError; the rack validates first and returns refusals.
 */
import {dbToLinear, truePeakLinear} from './true-peak-limiter.js';

export const FX_SOURCE_LIMITS = Object.freeze({
  version: 'fx-sources@1' as const,
  riserBars: Object.freeze([2, 4, 8] as const),
  riserMaxPeakDbfs: -12,
  impactMaxPeakDbfs: -9,
  impactMaxSeconds: 2,
  reverbMaxSeconds: 4,
  minBpm: 40, maxBpm: 300,
  /** Every generated buffer ends on a short raised-cosine fade: never a hard cut. */
  endFadeSeconds: 0.01,
});

export interface FxBuffer {
  readonly sampleRate: number;
  readonly frames: number;
  readonly channels: readonly Float32Array[];
  /** BS.1770 4x true-peak estimate (linear) after normalisation. */
  readonly truePeak: number;
}

const fail = (why: string): never => { throw new RangeError(why); };
function checkRate(rate: number): void {
  if (!Number.isFinite(rate) || rate < 8000 || rate > 384000) fail('Sample rate must be 8000 through 384000 Hz.');
}
function checkSeed(seed: number): void {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) fail('Seed must be an integer 0 through 2^32-1.');
}

/** mulberry32: small, fast, exactly reproducible 32-bit integer PRNG. Returns [-1, 1). */
export function seededNoise(seed: number): () => number {
  checkSeed(seed);
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

function endFade(channels: readonly Float32Array[], rate: number, seconds: number = FX_SOURCE_LIMITS.endFadeSeconds): void {
  for (const c of channels) {
    const n = Math.min(c.length, Math.max(1, Math.round(seconds * rate)));
    for (let i = 0; i < n; i++) c[c.length - n + i]! *= 0.5 + 0.5 * Math.cos(Math.PI * (i + 1) / n);
  }
}
function normalise(channels: Float32Array[], rate: number, peakDbfs: number): FxBuffer {
  const peak = truePeakLinear(channels);
  const target = dbToLinear(peakDbfs);
  if (peak > 0) {
    // Float32 rounding can nudge the estimate up by ~1e-7; keep a hair of margin below target.
    const scale = target * (1 - 1e-6) / peak;
    for (const c of channels) for (let i = 0; i < c.length; i++) c[i]! *= scale;
  }
  return {sampleRate: rate, frames: channels[0]!.length, channels, truePeak: truePeakLinear(channels)};
}

/** Zavalishin TPT state-variable filter step (stable under per-sample cutoff changes). */
class Svf {
  private ic1 = 0; private ic2 = 0;
  step(x: number, cutoff: number, rate: number, q: number): {lp: number; bp: number; hp: number} {
    const g = Math.tan(Math.PI * Math.min(cutoff, rate * 0.45) / rate), k = 1 / q;
    const a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
    const v3 = x - this.ic2, v1 = a1 * this.ic1 + a2 * v3, v2 = this.ic2 + a2 * this.ic1 + a3 * v3;
    this.ic1 = 2 * v1 - this.ic1; this.ic2 = 2 * v2 - this.ic2;
    return {lp: v2, bp: v1, hp: x - k * v1 - v2};
  }
}

export function barFrames(bpm: number, rate: number, bars = 1, beatsPerBar = 4): number {
  return Math.round(bars * beatsPerBar * 60 / bpm * rate);
}

export interface RiserOptions {
  readonly sampleRate: number; readonly bpm: number; readonly bars: 2 | 4 | 8; readonly seed: number;
  readonly peakDbfs?: number;
}
/**
 * Stereo noise riser exactly `bars` long: start it at downbeat - frames and it ends on the downbeat.
 * High-pass/band-pass blend whose cutoff sweeps exponentially upward; rising envelope; end fade.
 */
export function renderNoiseRiser(options: RiserOptions): FxBuffer {
  const {sampleRate: rate, bpm, bars, seed} = options, peakDbfs = options.peakDbfs ?? FX_SOURCE_LIMITS.riserMaxPeakDbfs;
  checkRate(rate); checkSeed(seed);
  if (!FX_SOURCE_LIMITS.riserBars.includes(bars)) fail('Riser length must be 2, 4 or 8 bars.');
  if (!Number.isFinite(bpm) || bpm < FX_SOURCE_LIMITS.minBpm || bpm > FX_SOURCE_LIMITS.maxBpm) fail('Riser BPM is outside 40-300.');
  if (!Number.isFinite(peakDbfs) || peakDbfs > FX_SOURCE_LIMITS.riserMaxPeakDbfs || peakDbfs < -60) fail('Riser peak must be -60 through -12 dBFS.');
  const frames = barFrames(bpm, rate, bars);
  const left = new Float32Array(frames), right = new Float32Array(frames);
  const noiseL = seededNoise(seed), noiseR = seededNoise((seed ^ 0x9e3779b9) >>> 0);
  const filterL = new Svf(), filterR = new Svf();
  const from = 300, to = Math.min(9000, rate * 0.4);
  for (let i = 0; i < frames; i++) {
    const t = i / frames, cutoff = from * Math.pow(to / from, t), env = t * t;
    const l = filterL.step(noiseL(), cutoff, rate, 1.4), r = filterR.step(noiseR(), cutoff, rate, 1.4);
    left[i] = env * (0.6 * l.bp + 0.4 * l.hp);
    right[i] = env * (0.6 * r.bp + 0.4 * r.hp);
  }
  endFade([left, right], rate);
  return normalise([left, right], rate, peakDbfs);
}

export interface ImpactOptions {
  readonly sampleRate: number; readonly seed: number; readonly seconds?: number; readonly peakDbfs?: number;
}
/** Downbeat impact: pitch-dropping sine boom plus a short low-passed noise transient, 2 ms attack. */
export function renderImpact(options: ImpactOptions): FxBuffer {
  const {sampleRate: rate, seed} = options;
  const seconds = options.seconds ?? 1.5, peakDbfs = options.peakDbfs ?? FX_SOURCE_LIMITS.impactMaxPeakDbfs;
  checkRate(rate); checkSeed(seed);
  if (!Number.isFinite(seconds) || seconds < 0.1 || seconds > FX_SOURCE_LIMITS.impactMaxSeconds) fail('Impact must be 0.1 through 2 seconds.');
  if (!Number.isFinite(peakDbfs) || peakDbfs > FX_SOURCE_LIMITS.impactMaxPeakDbfs || peakDbfs < -60) fail('Impact peak must be -60 through -9 dBFS.');
  const frames = Math.round(seconds * rate), attack = Math.max(1, Math.round(0.002 * rate));
  const left = new Float32Array(frames), right = new Float32Array(frames);
  const noise = seededNoise(seed);
  const jitter = 1 + 0.05 * noise(); // seed-dependent pitch
  let phase = 0, lowL = 0, lowR = 0;
  const lp = 1 - Math.exp(-2 * Math.PI * 2500 / rate);
  for (let i = 0; i < frames; i++) {
    const t = i / rate;
    phase += 2 * Math.PI * (40 + 80 * Math.exp(-t / 0.08)) * jitter / rate;
    const rise = i < attack ? (i + 1) / attack : 1;
    const boom = Math.sin(phase) * Math.exp(-t / (seconds * 0.25));
    lowL += lp * (noise() - lowL); lowR += lp * (noise() - lowR);
    const hit = Math.exp(-t / 0.03);
    left[i] = rise * (boom + 0.5 * hit * lowL);
    right[i] = rise * (boom + 0.5 * hit * lowR);
  }
  endFade([left, right], rate, 0.02);
  return normalise([left, right], rate, peakDbfs);
}

export interface ReverbImpulseOptions { readonly sampleRate: number; readonly seed: number; readonly seconds?: number; }
/** Decorrelated stereo exponential-decay impulse response with progressive high damping (<= 4 s). */
export function renderReverbImpulse(options: ReverbImpulseOptions): FxBuffer {
  const {sampleRate: rate, seed} = options, seconds = options.seconds ?? 2.5;
  checkRate(rate); checkSeed(seed);
  if (!Number.isFinite(seconds) || seconds < 0.1 || seconds > FX_SOURCE_LIMITS.reverbMaxSeconds) fail('Reverb impulse must be 0.1 through 4 seconds.');
  const frames = Math.round(seconds * rate), predelay = Math.round(0.01 * rate);
  const left = new Float32Array(frames), right = new Float32Array(frames);
  const noiseL = seededNoise(seed), noiseR = seededNoise((seed + 0x632be5ab) >>> 0);
  let l = 0, r = 0;
  for (let i = predelay; i < frames; i++) {
    const t = (i - predelay) / rate, decay = Math.exp(-6.907755 * t / seconds);
    const damping = 1 - Math.exp(-2 * Math.PI * (12000 * Math.exp(-2 * t / seconds) + 800) / rate);
    l += damping * (noiseL() - l); r += damping * (noiseR() - r);
    left[i] = decay * l; right[i] = decay * r;
  }
  endFade([left, right], rate, Math.min(0.05 * seconds, 0.2));
  return normalise([left, right], rate, -6);
}
