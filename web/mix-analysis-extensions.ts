/** Increment 4. Measurements on original-channel PCM within one bounded analysis window. */
import {Biquad, kFilters} from '../src/audio-analysis.js';
import type {CueBarFeatures, EnergyPoint, MixPcm} from '../src/mix-analysis.js';
import {EQ_SPLIT, highPassCoefficients, lowPassCoefficients} from './eq-choreography.js';

export const ANALYSIS_EXTENSIONS = 'mix-bars@1' as const;
export interface BarMeasurement {
  readonly lufs: number | null;
  readonly lowShare: number | null;
  readonly kickOnsets: number;
  readonly attacks: number;
}
export interface PhaseEvidence {
  /** Beat 0 of the measured reference window; support[i] is for beat i modulo four. */
  readonly anchorFrame: number;
  readonly support: readonly number[];
}

export function phaseEvidence(beats: readonly number[], phases: readonly {phase: number; value: number}[]): PhaseEvidence | undefined {
  const total = phases.reduce((sum, phase) => sum + phase.value, 0);
  if (beats.length < 8 || total <= 0) return undefined;
  const support = [0, 0, 0, 0];
  for (const phase of phases) support[phase.phase] = phase.value / total;
  return {anchorFrame: beats[0]!, support};
}

/** Ungated, K-weighted mean power of a complete bar. Silence has no finite LUFS value. */
export function barLoudness(weightedPower: number, frames: number): number | null {
  const mean = frames > 0 ? weightedPower / frames : 0;
  return mean > 0 ? -0.691 + 10 * Math.log10(mean) : null;
}

/** LR4 20–160 Hz energy / unfiltered energy; the result is undefined for silent input. */
export function lowBandShare(lowPower: number, fullPower: number): number | null {
  return fullPower > 0 ? Math.min(1, lowPower / fullPower) : null;
}

/** Continuous filters and 25 ms attack envelopes. Channel powers add, including opposite-polarity stereo. */
export function measureBarWindow(input: MixPcm, bars: readonly CueBarFeatures[], envelope: readonly EnergyPoint[]) {
  const rate = input.sampleRate, frames = input.channels[0]!.length;
  const hp = highPassCoefficients(rate, 20), lp = lowPassCoefficients(rate, EQ_SPLIT.lowMidHz);
  const filters = input.channels.map(() => [...kFilters(rate), hp, hp, lp, lp].map(c => new Biquad(c)));
  const barData: CueBarFeatures[] = [...bars], energy: EnergyPoint[] = [...envelope];
  const hop = Math.max(1, Math.round(rate * 0.025));
  let barIndex = 0, bin = 0, raw = 0, low = 0, weighted = 0, binPower = 0;
  let hopPower = 0, hopLow = 0, prev = 0, prevLow = 0, lastAttack = -4, lastKick = -4, attacks = 0, kicks = 0;
  for (let i = 0; i < frames; i++) {
    let power = 0, bass = 0, kPower = 0;
    for (let c = 0; c < filters.length; c++) {
      const f = filters[c]!, x = input.channels[c]![i]!;
      const k = f[1]!.next(f[0]!.next(x));
      const y = f[5]!.next(f[4]!.next(f[3]!.next(f[2]!.next(x))));
      power += x * x; bass += y * y; kPower += k * k;
    }
    binPower += power;
    if (i + 1 === energy[bin]?.endFrame) {
      const point = energy[bin]!;
      energy[bin++] = {...point, nativeRms: Math.sqrt(binPower / ((point.endFrame - point.startFrame) * filters.length))};
      binPower = 0;
    }
    const bar = bars[barIndex], inBar = bar !== undefined && i >= bar.frame;
    if (inBar) { raw += power; low += bass; weighted += kPower; }
    hopPower += power; hopLow += bass;
    if ((i + 1) % hop === 0) {
      const step = (i + 1) / hop;
      // A rise of at least 6 dB, above -55 dBFS, and a 75 ms refractory period.
      const floor = hop * filters.length * 10 ** -5.5;
      if (hopPower > Math.max(floor, prev * 4) && step - lastAttack >= 3) { if (inBar) attacks++; lastAttack = step; }
      if (hopLow > Math.max(floor, prevLow * 4) && step - lastKick >= 3) { if (inBar) kicks++; lastKick = step; }
      prev = hopPower; prevLow = hopLow; hopPower = 0; hopLow = 0;
    }
    if (bar && i + 1 === bar.endFrame) {
      barData[barIndex++] = {...bar, measurement: {lufs: barLoudness(weighted, bar.endFrame - bar.frame),
        lowShare: lowBandShare(low, raw), kickOnsets: kicks, attacks}};
      raw = 0; low = 0; weighted = 0; kicks = 0; attacks = 0;
    }
  }
  return {bars: barData, energy};
}

/** A relative attack-count floor: a quiet contrast against bars with repeated broadband or low attacks. */
export function drumlessBars(bars: readonly BarMeasurement[]): (boolean | null)[] {
  const upperQuartile = (values: number[]) => values.sort((a, b) => a - b)[Math.floor((values.length - 1) * 0.75)] ?? 0;
  const reference = Math.max(upperQuartile(bars.map(b => b.attacks)), upperQuartile(bars.map(b => b.kickOnsets)));
  return bars.map(b => {
    if (b.lowShare === null) return true;
    if (reference < 2) return b.attacks >= 2 || b.kickOnsets >= 2 ? false : null;
    return Math.max(b.attacks, b.kickOnsets) <= Math.floor(reference * 0.2);
  });
}

export interface SongEdges {
  readonly leadInSilenceSeconds: number | null;
  readonly tailSilenceSeconds: number | null;
  readonly fadeOutStartSeconds: number | null;
}
/** Native-channel RMS bins at the physical ends only. Stop at gaps in measured coverage. */
export function songEdges(curve: readonly EnergyPoint[], frames: number, rate: number): SongEdges {
  const audibleFloor = 0.001;
  let lead: number | null = null, tail: number | null = null, fade: number | null = null;
  let cursor = 0;
  for (const p of curve) {
    if (p.nativeRms === undefined || p.startFrame !== cursor) break;
    if (p.nativeRms > audibleFloor) { lead = cursor / rate; break; }
    cursor = p.endFrame;
    if (cursor === frames) lead = frames / rate;
  }
  cursor = frames;
  for (let i = curve.length - 1; i >= 0; i--) {
    const point = curve[i]!;
    if (point.nativeRms === undefined || point.endFrame !== cursor) break;
    if (point.nativeRms <= audibleFloor) {
      cursor = point.startFrame;
      if (cursor === 0) tail = frames / rate;
      continue;
    }
    tail = (frames - cursor) / rate;
    // A sustained decline lasting >= 1 second and >= 12 dB; stop on a plateau or reversal.
    let start = point;
    for (let j = i - 1; j >= 0; j--) {
      const earlier = curve[j]!;
      if (earlier.endFrame !== start.startFrame || earlier.nativeRms === undefined || earlier.nativeRms <= start.nativeRms! * 1.01) break;
      start = earlier;
    }
    if (point.endFrame - start.startFrame >= rate && start.nativeRms! >= point.nativeRms * 4) fade = start.startFrame / rate;
    break;
  }
  return {leadInSilenceSeconds: lead, tailSilenceSeconds: tail, fadeOutStartSeconds: fade};
}
