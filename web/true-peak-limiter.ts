/**
 * EMF-S22 increment 3a: pure, deterministic true-peak limiter core (no imports, no Web Audio).
 * The AudioWorklet wrapper (web/true-peak-worklet.ts) and Node tests run this same code.
 *
 * Detection: BS.1770-5 Annex 2 4x polyphase FIR estimate (the phases from src/audio-analysis.ts,
 * copied here so the worklet module has no dependency; a Node test asserts they are identical)
 * plus the sample peak. Gain: one stereo-linked gain for all channels, sliding minimum over the
 * lookahead, a box-filtered attack that reaches the required gain before the over arrives, and a
 * one-pole release. No makeup gain: below the ceiling the gain is exactly 1, so output equals the
 * input delayed by `latencyFrames`. This is engineering DSP evidence, never a listening claim.
 */
export const TRUE_PEAK_LIMITER = Object.freeze({
  version: 'true-peak-limiter@1' as const,
  ceilingDbtp: -1,
  lookaheadSeconds: 0.0015,
  releaseSeconds: 0.08,
  oversample: 4 as const,
  maxChannels: 8,
});

/** BS.1770-5 Annex 2, Table 1 (identical to TRUE_PEAK_PHASES in src/audio-analysis.ts). */
export const LIMITER_TRUE_PEAK_PHASES: readonly (readonly number[])[] = Object.freeze([
  Object.freeze([0.001708984375, 0.010986328125, -0.0196533203125, 0.033203125, -0.0594482421875,
    0.1373291015625, 0.97216796875, -0.102294921875, 0.047607421875, -0.026611328125,
    0.014892578125, -0.00830078125]),
  Object.freeze([-0.0291748046875, 0.029296875, -0.0517578125, 0.089111328125, -0.16650390625,
    0.465087890625, 0.77978515625, -0.2003173828125, 0.1015625, -0.0582275390625,
    0.0330810546875, -0.0189208984375]),
  Object.freeze([-0.0189208984375, 0.0330810546875, -0.0582275390625, 0.1015625, -0.2003173828125,
    0.77978515625, 0.465087890625, -0.16650390625, 0.089111328125, -0.0517578125,
    0.029296875, -0.0291748046875]),
  Object.freeze([-0.00830078125, 0.014892578125, -0.026611328125, 0.047607421875, -0.102294921875,
    0.97216796875, 0.1373291015625, -0.0594482421875, 0.033203125, -0.0196533203125,
    0.010986328125, 0.001708984375]),
]);
const TAPS = 12;
const PHASES = LIMITER_TRUE_PEAK_PHASES.map(phase => Float64Array.from(phase));

export const dbToLinear = (db: number): number => Math.pow(10, db / 20);
export const linearToDb = (linear: number): number => linear > 0 ? 20 * Math.log10(linear) : -Infinity;

/** Total delay. The detection FIR needs 11 frames of future; the attack ramp uses the rest. */
export function limiterLatencyFrames(sampleRate: number): number {
  return Math.max(TAPS, Math.round(sampleRate * TRUE_PEAK_LIMITER.lookaheadSeconds));
}

/** True peak (linear) of a finite clip with zero-extended boundaries and a sample-peak floor. */
export function truePeakLinear(channels: readonly ArrayLike<number>[]): number {
  let peak = 0;
  for (const channel of channels) {
    const length = channel.length;
    for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(channel[i]!));
    for (let n = 0; n < length + TAPS - 1; n++) {
      const first = Math.max(0, n - length + 1), last = Math.min(TAPS - 1, n);
      for (const phase of PHASES) {
        let s = 0;
        for (let k = first; k <= last; k++) s += phase[k]! * channel[n - k]!;
        peak = Math.max(peak, Math.abs(s));
      }
    }
  }
  return peak;
}

export interface LimiterStats {
  readonly frames: number;
  /** Lowest applied gain so far (1 = no reduction). */
  readonly minGain: number;
  readonly maxReductionDb: number;
  /** Non-finite input samples replaced by silence (hostile input never poisons the state). */
  readonly nonFiniteSamples: number;
}

export class TruePeakLimiter {
  readonly sampleRate: number;
  readonly channels: number;
  readonly latencyFrames: number;
  readonly attackFrames: number;
  readonly ceiling = dbToLinear(TRUE_PEAK_LIMITER.ceilingDbtp);
  private readonly releaseCoefficient: number;
  private readonly mask: number;
  private readonly history: Float64Array[];
  private readonly required: Float64Array;
  private readonly held: Float64Array;
  private position = 0;
  private envelope = 1;
  private frames = 0;
  private minGain = 1;
  private nonFinite = 0;

  constructor(sampleRate: number, channels: number) {
    if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 384000) {
      throw new RangeError('Limiter sample rate must be 8000 through 384000 Hz.');
    }
    if (!Number.isSafeInteger(channels) || channels < 1 || channels > TRUE_PEAK_LIMITER.maxChannels) {
      throw new RangeError(`Limiter channels must be 1 through ${TRUE_PEAK_LIMITER.maxChannels}.`);
    }
    this.sampleRate = sampleRate; this.channels = channels;
    this.latencyFrames = limiterLatencyFrames(sampleRate);
    // D = (A - 1) + (TAPS - 1): a box of A frames over a minimum spanning D + 1 detections.
    this.attackFrames = this.latencyFrames - (TAPS - 2);
    this.releaseCoefficient = 1 - Math.exp(-1 / (TRUE_PEAK_LIMITER.releaseSeconds * sampleRate));
    let size = 16;
    while (size < 2 * this.latencyFrames + TAPS + 4) size *= 2;
    this.mask = size - 1;
    this.history = Array.from({length: channels}, () => new Float64Array(size));
    this.required = new Float64Array(size).fill(1);
    this.held = new Float64Array(size).fill(1);
  }

  reset(): void {
    for (const h of this.history) h.fill(0);
    this.required.fill(1); this.held.fill(1);
    this.position = 0; this.envelope = 1; this.frames = 0; this.minGain = 1; this.nonFinite = 0;
  }

  stats(): LimiterStats {
    return {frames: this.frames, minGain: this.minGain, maxReductionDb: -linearToDb(this.minGain),
      nonFiniteSamples: this.nonFinite};
  }

  /**
   * Processes `frames` frames. Missing input channels are silence; output channels beyond
   * `channels` are left untouched. Output frame i is input frame i - latencyFrames times the gain.
   */
  process(inputs: readonly ArrayLike<number>[], outputs: readonly Float32Array[], frames: number): void {
    const mask = this.mask, latency = this.latencyFrames, attack = this.attackFrames, ceiling = this.ceiling;
    const history = this.history, required = this.required, held = this.held, channels = this.channels;
    for (let i = 0; i < frames; i++) {
      const pos = this.position;
      let peak = 0;
      for (let ch = 0; ch < channels; ch++) {
        const source = inputs[ch];
        let v = source && i < source.length ? Number(source[i]) : 0;
        if (!Number.isFinite(v)) { v = 0; this.nonFinite++; }
        const h = history[ch]!;
        h[pos] = v;
        const a = Math.abs(v);
        if (a > peak) peak = a;
        for (let p = 0; p < 4; p++) {
          const phase = PHASES[p]!;
          let s = 0;
          for (let k = 0; k < TAPS; k++) s += phase[k]! * h[(pos - k) & mask]!;
          const m = Math.abs(s);
          if (m > peak) peak = m;
        }
      }
      // The detection at pos covers input frames pos-11..pos.
      required[pos] = peak > ceiling ? ceiling / peak : 1;
      // Held gain for input frame pos-D: minimum over detections pos-D..pos, which covers every
      // FIR window touching any of the next A frames starting at pos-D.
      let u = 1;
      for (let k = 0; k <= latency; k++) { const r = required[(pos - k) & mask]!; if (r < u) u = r; }
      held[(pos - latency) & mask] = u;
      // Box attack: the mean of the last A held values is <= the requirement at pos-D.
      let sum = 0;
      for (let j = 0; j < attack; j++) sum += held[(pos - latency - j) & mask]!;
      const target = sum / attack;
      let env = this.envelope;
      if (target <= env) env = target;
      else {
        env += (target - env) * this.releaseCoefficient;
        if (target >= 1 && 1 - env < 1e-9) env = 1;
      }
      this.envelope = env;
      if (env < this.minGain) this.minGain = env;
      const delayed = (pos - latency) & mask;
      for (let ch = 0; ch < channels; ch++) {
        const out = outputs[ch];
        if (out) out[i] = env === 1 ? history[ch]![delayed]! : env * history[ch]![delayed]!;
      }
      this.position = (pos + 1) & mask;
      this.frames++;
    }
  }
}

/** Offline convenience: limits whole clips, flushes the lookahead and returns time-aligned output. */
export function limitClip(channels: readonly Float32Array[], sampleRate: number): {output: Float32Array[]; stats: LimiterStats; latencyFrames: number} {
  const limiter = new TruePeakLimiter(sampleRate, channels.length);
  const length = channels[0]?.length ?? 0, latency = limiter.latencyFrames;
  const padded = channels.map(c => { const p = new Float32Array(length + latency); p.set(c); return p; });
  const raw = channels.map(() => new Float32Array(length + latency));
  limiter.process(padded, raw, length + latency);
  return {output: raw.map(r => r.slice(latency)), stats: limiter.stats(), latencyFrames: latency};
}
