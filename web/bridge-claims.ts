/**
 * bridge-claims@1 (engine increment 7): what each tempo bridge promises, measured on the rendered transition.
 * Judged beside (never instead of) thresholds@1 and transition-safety@1, which apply unchanged; missing evidence
 * fails, it never passes. Every limit is an engineering starting point, not calibrated against listening.
 *
 * - All bridges: loudness continuity. The mix may not rise more than 3 LU over the louder native song nor drop more
 *   than 6 LU below the quieter one (400 ms K-weighted windows), as recipe-claims@2 does for the layered entry.
 * - Beatless bridge: the drum-less side really has no beat while both songs sound (measured low-band onsets per bar).
 * - Drum-loop bridge: B's kicks land on the loop's kicks (onset-envelope lag and correlation after B's entry), and the
 *   loop's native-rate and WSOLA shares sit inside their bounds.
 * - Reverb tail: the wash stays well under B and carries little low end.
 * - Every bridge: no lead over lead where both songs have a supported, high lead estimate.
 */
import {Biquad, kFilters} from '../src/audio-analysis.js';
import {highPassCoefficients, lowPassCoefficients, EQ_SPLIT} from './eq-choreography.js';
import {leadClash, TEMPO_BRIDGE_LIMITS, type BridgeKind, type TempoBridgeInfo} from './tempo-bridges.js';

export const BRIDGE_CLAIMS_VERSION = 'bridge-claims@1' as const;
export interface BridgeRender {
  readonly sampleRate: number; readonly S: number; readonly T: number; readonly E: number;
  readonly mix: readonly Float64Array[]; readonly aOut: readonly Float64Array[]; readonly bOut: readonly Float64Array[];
  readonly aNative: readonly Float64Array[]; readonly bNative: readonly Float64Array[];
}
export interface BridgeMeasurements {
  readonly version: typeof BRIDGE_CLAIMS_VERSION;
  readonly kind: BridgeKind;
  /** Largest 400 ms rise of the mix over the louder native song, LU (null = nothing audible). */
  readonly riseOverLouderLu: number | null;
  /** Deepest 400 ms drop below the quieter audible native song, LU (null = nothing audible). */
  readonly dipUnderQuieterLu: number | null;
  /** Beatless: low-band onsets per bar on the drum-less side during the overlap. */
  readonly drumlessOnsetsPerBar: number | null;
  /** Drum loop: best kick-envelope lag (ms, absolute) and correlation between the loop and B after B's entry. */
  readonly lockErrorMs: number | null; readonly lockCorrelation: number | null;
  /** Reverb tail: B's K-weighted level over the outgoing wash after B's entry (dB), and the wash's low-band share. */
  readonly tailBelowBDb: number | null; readonly tailLowShare: number | null;
  readonly ratesOk: boolean;
  readonly leadClash: boolean | null;
}
const db = (ratio: number) => 10 * Math.log10(ratio);
const round = (n: number | null, digits = 3) => n === null || !Number.isFinite(n) ? null : Math.round(n * 10 ** digits) / 10 ** digits;
function prefix(values: Float64Array): Float64Array {
  const sum = new Float64Array(values.length + 1);
  for (let i = 0; i < values.length; i++) sum[i + 1] = sum[i]! + values[i]!;
  return sum;
}
const mean = (sum: Float64Array, a: number, b: number) => (sum[b]! - sum[a]!) / Math.max(1, b - a);
function weighted(channels: readonly Float64Array[], rate: number): Float64Array {
  const [shelf, rlb] = kFilters(rate), out = new Float64Array(channels[0]!.length);
  for (const ch of channels) {
    const f1 = new Biquad(shelf), f2 = new Biquad(rlb);
    for (let n = 0; n < ch.length; n++) { const y = f2.next(f1.next(ch[n]!)); out[n] = out[n]! + y * y; }
  }
  return out;
}
function lowBand(channels: readonly Float64Array[], rate: number): Float64Array {
  const c = lowPassCoefficients(rate, EQ_SPLIT.lowMidHz), out = new Float64Array(channels[0]!.length);
  for (const ch of channels) {
    const f1 = new Biquad(c), f2 = new Biquad(c), hp = new Biquad(highPassCoefficients(rate, 20));
    for (let n = 0; n < ch.length; n++) { const y = f2.next(f1.next(hp.next(ch[n]!))); out[n] = out[n]! + y * y; }
  }
  return out;
}
function raw(channels: readonly Float64Array[]): Float64Array {
  const out = new Float64Array(channels[0]!.length);
  for (const ch of channels) for (let n = 0; n < ch.length; n++) out[n] = out[n]! + ch[n]! * ch[n]!;
  return out;
}

/** Low-band onsets in [from, to): 25 ms hops, a 6 dB rise over the lower of the two previous hops, -55 dB floor, 75 ms apart. */
function lowOnsets(low: Float64Array, channels: number, rate: number, from: number, to: number): number {
  const hop = Math.max(1, Math.round(rate * 0.025)), sum = prefix(low), refractory = Math.ceil(0.075 * rate / hop);
  const start = Math.max(0, from - 8 * hop);
  let count = 0, last = -Infinity, p1 = -200, p2 = -200, k = 0;
  for (let at = start; at + hop <= to; at += hop, k++) {
    const level = db(Math.max(1e-20, mean(sum, at, at + hop) / channels));
    if (at >= from && level >= -55 && level - Math.min(p1, p2) >= 6 && k - last >= refractory) { count++; last = k; }
    p2 = p1; p1 = level;
  }
  return count;
}

/**
 * Normalized cross-correlation of low-band onset envelopes (2 ms hops, rises summed over a 10 ms box so a
 * pitch-moved or WSOLA-smeared attack still meets its partner) within +/-30 ms.
 */
function lock(a: Float64Array, b: Float64Array, rate: number, from: number, to: number): {lagMs: number; correlation: number} | null {
  const hop = Math.max(1, Math.round(rate * 0.002)), sa = prefix(a), sb = prefix(b), n = Math.floor((to - from) / hop);
  if (n < 50) return null;
  const env = (sum: Float64Array) => {
    const level = Float64Array.from({length: n}, (_, i) => Math.sqrt(mean(sum, from + i * hop, from + (i + 1) * hop)));
    const rise = Float64Array.from(level, (v, i) => i ? Math.max(0, v - level[i - 1]!) : 0), box = prefix(rise);
    return Float64Array.from(rise, (_, i) => box[Math.min(n, i + 3)]! - box[Math.max(0, i - 2)]!);
  };
  const ea = env(sa), eb = env(sb), maxLag = Math.round(0.03 * rate / hop);
  let best: {lagMs: number; correlation: number} | null = null;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let xy = 0, xx = 0, yy = 0;
    for (let i = Math.max(0, -lag); i < Math.min(n, n - lag); i++) { const x = ea[i + lag]!, y = eb[i]!; xy += x * y; xx += x * x; yy += y * y; }
    if (xx <= 1e-24 || yy <= 1e-24) continue;
    const c = xy / Math.sqrt(xx * yy);
    if (!best || c > best.correlation) best = {lagMs: Math.abs(lag) * hop * 1000 / rate, correlation: c};
  }
  return best;
}

/** Measure one bridge on its render. Pure and deterministic. */
export function measureBridge(render: BridgeRender, info: TempoBridgeInfo): BridgeMeasurements {
  const rate = render.sampleRate, {S, T, E} = render, length = render.mix[0]!.length, ch = render.mix.length;
  const bFromT = render.bNative.map(c => Float64Array.from(c, (v, n) => n >= T ? v : 0));
  // Continuity (as recipe-claims@2 measures the layered entry).
  const eMix = prefix(weighted(render.mix, rate)), eA = prefix(weighted(render.aNative, rate)), eB = prefix(weighted(bFromT, rate));
  const audible = (energy: number) => -0.691 + db(Math.max(1e-30, energy)) >= -70;
  const size = Math.round(0.4 * rate), hop = Math.round(0.1 * rate);
  let rise: number | null = null, under: number | null = null;
  for (let s = 0; s + size <= length; s += hop) {
    if (s >= Math.max(E, S + 1) || s + size <= S) continue;
    const e = s + size, a = mean(eA, s, e), b = mean(eB, s, e), louder = Math.max(a, b);
    if (!audible(louder)) continue;
    const mix = Math.max(1e-30, mean(eMix, s, e));
    rise = Math.max(rise ?? -Infinity, db(mix / louder));
    const quieter = audible(a) && audible(b) ? Math.min(a, b) : louder;
    under = Math.max(under ?? -Infinity, Math.min(60, db(quieter / mix)));
  }
  let drumlessOnsetsPerBar: number | null = null, lockErrorMs: number | null = null, lockCorrelation: number | null = null;
  let tailBelowBDb: number | null = null, tailLowShare: number | null = null, ratesOk = true;
  if (info.kind === 'beatless' && info.drumlessBars && info.side) {
    const side = info.side === 'from' ? render.aNative : render.bNative;
    drumlessOnsetsPerBar = lowOnsets(lowBand(side, rate), ch, rate, T, E) / info.drumlessBars;
  }
  if (info.kind === 'drum-loop' && info.loop) {
    const l = info.loop, L = TEMPO_BRIDGE_LIMITS;
    ratesOk = l.nativeRate >= L.nativeRate.min - 1e-9 && l.nativeRate <= L.nativeRate.max + 1e-9 &&
      (l.stretch === 1 || l.stretch >= L.stretch.min - 1e-9 && l.stretch <= L.stretch.max + 1e-9);
    const got = lock(lowBand(render.aNative, rate), lowBand(bFromT, rate), rate, T, E);
    if (got) { lockErrorMs = got.lagMs; lockCorrelation = got.correlation; }
  }
  if (info.kind === 'reverb-tail') {
    const aOut = render.aOut, wA = mean(prefix(weighted(aOut, rate)), T, E), wB = mean(eB, T, E);
    if (audible(wB)) tailBelowBDb = db(wB / Math.max(1e-30, wA));
    const total = mean(prefix(raw(aOut)), T, E);
    tailLowShare = total > 1e-20 ? mean(prefix(lowBand(aOut, rate)), T, E) / total : 0;
  }
  return {version: BRIDGE_CLAIMS_VERSION, kind: info.kind, riseOverLouderLu: round(rise), dipUnderQuieterLu: round(under),
    drumlessOnsetsPerBar: round(drumlessOnsetsPerBar), lockErrorMs: round(lockErrorMs), lockCorrelation: round(lockCorrelation),
    tailBelowBDb: round(tailBelowBDb), tailLowShare: round(tailLowShare, 4), ratesOk, leadClash: leadClash(info.lead.from, info.lead.to)};
}

export type BridgeMetric = 'bridgeEvidence' | 'bridgeBeatOverlap' | 'bridgeLock' | 'bridgeRate' | 'bridgeTail' | 'bridgeLead';
export interface BridgeFlag {readonly metric: BridgeMetric; readonly level: 'fail'; readonly value: number | null; readonly threshold: number | null; readonly note: string}
/** Kind-specific bridge-claims@1 flags (continuity is judged through the loudness rule). Missing evidence fails. */
export function judgeBridge(kind: BridgeKind, m: BridgeMeasurements | undefined): BridgeFlag[] {
  const L = TEMPO_BRIDGE_LIMITS, flags: BridgeFlag[] = [];
  const fail = (metric: BridgeMetric, value: number | null, threshold: number | null, note: string) => flags.push({metric, level: 'fail', value, threshold, note});
  if (!m || m.version !== BRIDGE_CLAIMS_VERSION || m.kind !== kind) { fail('bridgeEvidence', null, null, `${kind} bridge measurements are missing`); return flags; }
  if (kind === 'beatless') {
    if (m.drumlessOnsetsPerBar === null) fail('bridgeEvidence', null, null, 'no beat measurement on the drum-less side');
    else if (m.drumlessOnsetsPerBar > L.drumlessMaxOnsetsPerBar) fail('bridgeBeatOverlap', m.drumlessOnsetsPerBar, L.drumlessMaxOnsetsPerBar,
      'the drum-less side has a measurable beat during the overlap (beat over beat)');
  }
  if (kind === 'drum-loop') {
    if (!m.ratesOk) fail('bridgeRate', null, null, `the loop's native rate or WSOLA share is outside ${L.nativeRate.min}-${L.nativeRate.max} / ${L.stretch.min}-${L.stretch.max}`);
    if (m.lockErrorMs === null || m.lockCorrelation === null) fail('bridgeEvidence', null, null, 'no kick-envelope lock measurement after B\'s entry');
    else {
      if (m.lockErrorMs > L.lockMaxMs) fail('bridgeLock', m.lockErrorMs, L.lockMaxMs, 'B\'s kicks do not land on the loop\'s kicks');
      if (m.lockCorrelation < L.lockMinCorrelation) fail('bridgeLock', m.lockCorrelation, L.lockMinCorrelation, 'the loop and B share too little kick pattern after the lock');
    }
  }
  if (kind === 'reverb-tail') {
    if (m.tailBelowBDb === null || m.tailLowShare === null) fail('bridgeEvidence', null, null, 'no tail measurement under B');
    else {
      if (m.tailBelowBDb < L.reverb.minBelowBDb) fail('bridgeTail', m.tailBelowBDb, L.reverb.minBelowBDb, 'the reverb wash is not far enough under B');
      if (m.tailLowShare > L.reverb.maxLowShare) fail('bridgeTail', m.tailLowShare, L.reverb.maxLowShare, 'the reverb wash carries too much low end');
    }
  }
  if (m.leadClash === true) fail('bridgeLead', null, null, 'both songs carry a high lead estimate during the bridge (lead over lead)');
  return flags;
}

/** Shape check for a recorded (worker) measurement before it is re-judged. */
export function validBridgeMeasurements(m: unknown): m is BridgeMeasurements {
  const b = m as BridgeMeasurements, nullable = (n: unknown) => n === null || typeof n === 'number' && Number.isFinite(n);
  return !!b && typeof b === 'object' && b.version === BRIDGE_CLAIMS_VERSION && ['beatless', 'drum-loop', 'reverb-tail', 'echo-time'].includes(b.kind) &&
    [b.riseOverLouderLu, b.dipUnderQuieterLu, b.drumlessOnsetsPerBar, b.lockErrorMs, b.lockCorrelation, b.tailBelowBDb, b.tailLowShare].every(nullable) &&
    typeof b.ratesOk === 'boolean' && (b.leadClash === null || typeof b.leadClash === 'boolean');
}
