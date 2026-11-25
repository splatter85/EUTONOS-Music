/**
 * Transition engine increment 7: tempo bridges and tails (tempo-bridge@1).
 *
 * Four route-free candidates for large tempo gaps. B always plays at its own tempo and is never stretched.
 * - Beatless bridge: A's exit or B's entry is a measured drum-less run (increment-4 bar evidence); the two songs
 *   overlap there at their own tempi, so no two beats sound together.
 * - Drum-loop bridge: one or two drum-heavy, low-harmony bars of A are looped and the loop's speed ramps to B's
 *   tempo (a native-rate ramp, pitch moves, 0.8-1.25, plus a pitch-kept WSOLA share within 0.85-1.15 when the gap
 *   needs it); B enters on a loop downbeat once the loop runs at B's tempo.
 * - Echo time: the filtered echo reset with its delay taken from B's beat instead of A's (an explore parameter).
 * - Reverb tail: A's last two beats feed an original high-passed reverb wash that rings over B's entry.
 * Each refuses (unavailable, never a cut) without its evidence. Every number here is an engineering starting
 * point; listening is NOT TESTED.
 */
import {composeRampInStart, nativeRateInputAt, outgoingStretchPeakLimit, rampInInputAt, renderTimePitch, TIME_PITCH_LIMITS,
  type NativeRateRamp, type RampIn} from '../src/time-pitch.js';
import {crossfadeAutomation, validateMixAutomation, type MixAutomation, type MixAutomationPoint} from '../src/mix-automation.js';
import type {MixAnalysis, MixPcm} from '../src/mix-analysis.js';
import type {DecodedRecording} from '../src/web-audio.js';
import {Biquad} from '../src/audio-analysis.js';
import {drumlessBars} from './mix-analysis-extensions.js';
import {highPassCoefficients} from './eq-choreography.js';
import type {SongStructure} from './mix-structure.js';

export const TEMPO_BRIDGE_VERSION = 'tempo-bridge@1' as const;
export const TEMPO_BRIDGE_LIMITS = Object.freeze({
  /** Beatless bridge: tempo gaps it may cover (the drum-less side carries the overlap). */
  beatlessGap: Object.freeze({min: 0.08, max: 0.42}),
  /** Drum-loop bridge: tempo gaps it may cover. */
  loopGap: Object.freeze({min: 0.17, max: 0.42}),
  /** Gaps where the deterministic ladder tries the bridges (the explore menu and pair search use each recipe's own range). */
  ladderGap: Object.freeze({min: 0.17, max: 0.42}),
  /** Reverb tail and B-beat echo: from this gap up (below it a crossfade or A's echo already fits). */
  tailMinGap: 0.04,
  /** Native-rate (pitch-moving) share of the loop's speed change. */
  nativeRate: Object.freeze({min: 0.8, max: 1.25}),
  /** Pitch-kept WSOLA share: the existing time-stretch bounds, unchanged. */
  stretch: Object.freeze({min: TIME_PITCH_LIMITS.minTempoRatio, max: TIME_PITCH_LIMITS.maxTempoRatio}),
  /** Drum-less bars used by a beatless bridge, longest first. */
  beatlessBars: Object.freeze([8, 4] as const),
  /** Loop lengths in A bars, longest first. */
  loopBars: Object.freeze([2, 1] as const),
  /** A bars of loop audio consumed while the loop's speed ramps. */
  loopRampBars: 4,
  /** B bars that B and the locked loop overlap, longest first. */
  loopOverlapBars: Object.freeze([4, 2] as const),
  /** A bar counts as audible at or above this K-weighted bar loudness (a silent bar is not a drum-less section). */
  audibleLufs: -45,
  /** A drum-heavy bar: measured, not drum-less, with at least these low (kick) onsets and broadband attacks. */
  drumHeavy: Object.freeze({minKickOnsets: 3, minAttacks: 4}),
  /** Declared deepest drop below the quieter native song (continuity claim). */
  maxDipLu: 6,
  /** Largest rise of the mix over the louder native song (the thresholds@1 3 LU fail value, unchanged). */
  maxRiseLu: 3,
  /** Measured low-band onsets per bar on the drum-less side during a beatless overlap (a beat gives 4 or more). */
  drumlessMaxOnsetsPerBar: 1.5,
  /** Drum-loop lock: largest measured kick-envelope lag between the loop and B, and the least correlation. */
  lockMaxMs: 25, lockMinCorrelation: 0.3,
  reverb: Object.freeze({preRollBeats: 2, tailSeconds: 3, rt60Seconds: 2.2, highPassHz: 300, wetDb: -9, dryFadeSeconds: 0.15,
    tailFadeSeconds: 0.25, minBelowBDb: 6, maxLowShare: 0.25}),
  echo: Object.freeze({preRollBeats: 2, tailBeats: 8, feedback: 0.3, highPassHz: 400}),
});
export const BRIDGE_KEYS = Object.freeze({
  beatless: 'fallback-beatless-bridge', loop: 'fallback-drum-loop-bridge', reverb: 'fallback-reverb-tail',
  echoB: 'fallback-echo-reset/b-beat'} as const);
/** Explore-menu keys this increment adds (explore-menu@1 keeps every other key). */
export const BRIDGE_MENU_KEYS: readonly string[] = Object.freeze(Object.values(BRIDGE_KEYS));
export type BridgeRecipe = 'fallback-beatless-bridge' | 'fallback-drum-loop-bridge' | 'fallback-reverb-tail';
export type BridgeKind = 'beatless' | 'drum-loop' | 'reverb-tail' | 'echo-time';
export type EchoTime = 'a-beat' | 'b-beat';

// ---------------------------------------------------------------------------------------------
// Lead/vocal presence (coarse)
// ---------------------------------------------------------------------------------------------
/**
 * Coarse lead/vocal presence over a span. `absent` means no supported estimate (no structure and no supplied
 * spans), never "no vocal". Supplied vocal spans win; otherwise the section mid-band proxy (mix-structure@1),
 * which is NOT vocal detection.
 */
export type LeadTier = 'high' | 'medium' | 'low' | 'absent';
export interface LeadEstimate {readonly tier: LeadTier; readonly source: 'vocal-spans' | 'mid-band-proxy' | 'none'; readonly value: number | null}
const ABSENT: LeadEstimate = Object.freeze({tier: 'absent', source: 'none', value: null});
export function leadPresence(analysis: MixAnalysis | null, structure: SongStructure | null, start: number, end: number): LeadEstimate {
  if (!(end > start)) return ABSENT;
  const spans = analysis?.vocalSpans;
  if (spans && spans.length) {
    let covered = 0;
    for (const s of spans) covered += Math.max(0, Math.min(end, s.endFrame) - Math.max(start, s.startFrame));
    const f = covered / (end - start);
    return {tier: f >= 0.5 ? 'high' : f > 0.1 ? 'medium' : 'low', source: 'vocal-spans', value: Math.round(f * 1000) / 1000};
  }
  let sum = 0, weight = 0;
  for (const s of structure?.sections ?? []) {
    const w = Math.max(0, Math.min(end, s.endFrame) - Math.max(start, s.startFrame));
    sum += w * s.vocal; weight += w;
  }
  if (weight <= 0) return ABSENT;
  const v = sum / weight;
  return {tier: v >= 0.75 ? 'high' : v >= 0.5 ? 'medium' : 'low', source: 'mid-band-proxy', value: Math.round(v * 1000) / 1000};
}
/** Lead over lead: both estimates supported and high. Null when either is unsupported (unjudged, never a pass claim). */
export function leadClash(a: LeadEstimate, b: LeadEstimate): boolean | null {
  return a.tier === 'absent' || b.tier === 'absent' ? null : a.tier === 'high' && b.tier === 'high';
}

// ---------------------------------------------------------------------------------------------
// Measured bar evidence (increment 4)
// ---------------------------------------------------------------------------------------------
export interface BridgeBar {
  readonly frame: number; readonly endFrame: number;
  readonly drumless: boolean | null; readonly audible: boolean;
  readonly kickOnsets: number; readonly attacks: number; readonly harmonic: number;
}
export interface SongBridgeEvidence {readonly bars: readonly BridgeBar[]; readonly harmonicMedian: number}
const evidenceCache = new WeakMap<MixAnalysis, SongBridgeEvidence | null>();
/** Bars with native measurements only; null when the analysis has none (the evidence is never invented). */
export function songBridgeEvidence(analysis: MixAnalysis | null): SongBridgeEvidence | null {
  if (!analysis) return null;
  if (evidenceCache.has(analysis)) return evidenceCache.get(analysis)!;
  const measured = (analysis.cueFeatures ?? []).filter(b => b.measurement);
  let evidence: SongBridgeEvidence | null = null;
  if (measured.length >= 4) {
    const drumless = drumlessBars(measured.map(b => b.measurement!));
    const bars = measured.map((b, i) => ({frame: b.frame, endFrame: b.endFrame, drumless: drumless[i]!,
      audible: b.measurement!.lufs !== null && b.measurement!.lufs >= TEMPO_BRIDGE_LIMITS.audibleLufs,
      kickOnsets: b.measurement!.kickOnsets, attacks: b.measurement!.attacks, harmonic: b.harmonicEnergy}));
    const sorted = bars.map(b => b.harmonic).sort((x, y) => x - y);
    evidence = {bars, harmonicMedian: sorted[Math.floor((sorted.length - 1) / 2)]!};
  }
  evidenceCache.set(analysis, evidence);
  return evidence;
}
/** `count` contiguous measured bars starting at `frame` (each within 1/8 bar of the grid), or null. */
export function barsAt(e: SongBridgeEvidence, frame: number, count: number, barFrames: number): BridgeBar[] | null {
  const tol = barFrames / 8, out: BridgeBar[] = [];
  for (let i = 0; i < count; i++) {
    const at = frame + i * barFrames;
    const bar = e.bars.find(b => Math.abs(b.frame - at) <= tol && Math.abs(b.endFrame - b.frame - barFrames) <= tol);
    if (!bar) return null;
    out.push(bar);
  }
  return out;
}
export const isDrumHeavy = (b: BridgeBar, e: SongBridgeEvidence): boolean => b.drumless === false && b.audible &&
  b.kickOnsets >= TEMPO_BRIDGE_LIMITS.drumHeavy.minKickOnsets && b.attacks >= TEMPO_BRIDGE_LIMITS.drumHeavy.minAttacks &&
  b.harmonic <= e.harmonicMedian;

// ---------------------------------------------------------------------------------------------
// Plan data
// ---------------------------------------------------------------------------------------------
export interface DrumLoopInfo {
  /** Loop source in A buffer frames: the drum-heavy bars ending at the exit downbeat. */
  readonly startFrame: number; readonly frames: number; readonly bars: 1 | 2;
  /** Native-rate (pitch-moving) target and pitch-kept WSOLA target; their product is B/A tempo. */
  readonly nativeRate: number; readonly stretch: number;
  /** Output frames of the shared linear ramp (B enters here) and the WSOLA ramp in its own output frames. */
  readonly rampFrames: number; readonly stretchRampFrames: number;
  /** Loop input consumed during the ramp (whole loops, so B enters on a loop downbeat). */
  readonly rampInputFrames: number;
  /** Unrolled loop input rendered. */
  readonly inputFrames: number;
  /** Plan-math lock error at B's entry, output frames (rounding only). */
  readonly lockErrorFrames: number;
}
export interface ReverbTailInfo {
  readonly preRollFrames: number; readonly tailFrames: number; readonly rt60Seconds: number;
  readonly highPassHz: number; readonly wetDb: number;
}
export interface TempoBridgeInfo {
  readonly version: typeof TEMPO_BRIDGE_VERSION;
  readonly kind: BridgeKind;
  /** Explore-menu / exclusion key. */
  readonly key: string;
  readonly lead: {readonly from: LeadEstimate; readonly to: LeadEstimate};
  /** Beatless: which song's measured drum-less run carries the overlap, and how many bars. */
  readonly side?: 'from' | 'to';
  readonly drumlessBars?: number;
  readonly loop?: DrumLoopInfo;
  readonly reverb?: ReverbTailInfo;
  readonly echoTime?: EchoTime;
  readonly echoDelayFrames?: number;
  /** A's audio from the graph start is this deterministic render (drum loop, reverb tail) of A's source frames. */
  readonly outgoing?: {readonly sourceStartFrame: number; readonly sourceFrames: number; readonly frames: number};
}
export interface BridgeSong {readonly analysis: MixAnalysis | null; readonly structure: SongStructure | null}
export interface BridgeInputs {readonly from: BridgeSong; readonly to: BridgeSong}
export interface BridgeContext {
  readonly fromBpm: number; readonly fromBarFrames: number; readonly toBpm: number; readonly toBarFrames: number;
  readonly exitFrame: number; readonly entryFrame: number; readonly fromFrames: number; readonly toFrames: number;
  readonly sampleRate: number; readonly earliestFrame: number;
  readonly inputs: BridgeInputs | null;
  /** Exclusion of one length (bars) of a key, as the planner's route-free rule decides it. */
  readonly excluded?: (key: string, bars: number) => boolean;
}
export interface BridgePlanned {
  readonly ok: true; readonly recipe: BridgeRecipe | 'fallback-echo-reset'; readonly key: string; readonly bars: number;
  readonly overlapFrames: number; readonly preRollFrames: number; readonly entryDelayFrames: number;
  readonly automation: {readonly outgoing: MixAutomation; readonly incoming: MixAutomation};
  readonly info: TempoBridgeInfo;
  /** Plain words for the plan reason. */
  readonly what: string;
}
export type BridgeOutcome = BridgePlanned | {readonly ok: false; readonly reason: string};
const refuse = (reason: string): BridgeOutcome => ({ok: false, reason});
const gapOf = (c: BridgeContext): number => Math.abs(c.toBpm / c.fromBpm - 1);
const pctText = (x: number): string => `${Math.round(x * 100)}%`;
const lane = (d: number, v: number): MixAutomationPoint[] => [{frame: 0, value: v}, {frame: d, value: v}];
const neutral = (d: number, rate: number) => ({durationFrames: d, lowShelfDb: lane(d, 0), highPassHz: lane(d, 0), lowPassHz: lane(d, rate / 2)});
const leads = (c: BridgeContext, a0: number, a1: number, b0: number, b1: number) => ({
  from: leadPresence(c.inputs?.from.analysis ?? null, c.inputs?.from.structure ?? null, a0, a1),
  to: leadPresence(c.inputs?.to.analysis ?? null, c.inputs?.to.structure ?? null, b0, b1)});

/** Equal-power overlap; the drummed side's low end leaves (side 'to') or arrives (side 'from') late. */
export function beatlessAutomation(durationFrames: number, sampleRate: number, side: 'from' | 'to'): {outgoing: MixAutomation; incoming: MixAutomation} {
  const fade = crossfadeAutomation(durationFrames, sampleRate), d = durationFrames, at = (t: number) => Math.round(t * d);
  const out = side === 'to'
    ? {outgoing: {...fade.outgoing, highPassHz: [{frame: 0, value: 0}, {frame: at(0.3), value: 0}, {frame: at(0.7), value: 150}, {frame: d, value: 300}]}, incoming: fade.incoming}
    : {outgoing: fade.outgoing, incoming: {...fade.incoming, lowShelfDb: [{frame: 0, value: -9}, {frame: at(0.25), value: -9}, {frame: at(0.6), value: 0}, {frame: d, value: 0}]}};
  validateMixAutomation(out.outgoing, sampleRate); validateMixAutomation(out.incoming, sampleRate);
  return out;
}

/** Beatless bridge on a measured drum-less run of A (from the exit) or B (from the entry). */
export function planBeatlessBridge(c: BridgeContext): BridgeOutcome {
  const L = TEMPO_BRIDGE_LIMITS, gap = gapOf(c), key = BRIDGE_KEYS.beatless;
  if (gap < L.beatlessGap.min || gap > L.beatlessGap.max) return refuse(`tempo change ${pctText(gap)} is outside the beatless bridge's ${pctText(L.beatlessGap.min)}-${pctText(L.beatlessGap.max)}`);
  const fromE = songBridgeEvidence(c.inputs?.from.analysis ?? null), toE = songBridgeEvidence(c.inputs?.to.analysis ?? null);
  if (!fromE && !toE) return refuse('no measured bar evidence (drum-less bars) for either song');
  let why = 'neither A\'s exit nor B\'s entry starts a measured drum-less run of 4 bars';
  for (const bars of L.beatlessBars) for (const side of ['from', 'to'] as const) {
    const e = side === 'from' ? fromE : toE, barFrames = side === 'from' ? c.fromBarFrames : c.toBarFrames;
    if (!e || c.excluded?.(key, bars)) continue;
    const list = barsAt(e, side === 'from' ? c.exitFrame : c.entryFrame, bars, barFrames);
    if (!list || !list.every(b => b.drumless === true && b.audible)) continue;
    const overlap = Math.round(bars * barFrames);
    if (c.exitFrame < c.earliestFrame || c.exitFrame < 0 || c.exitFrame + overlap > c.fromFrames || c.entryFrame + overlap > c.toFrames) {
      why = 'too little audio left for the beatless overlap'; continue;
    }
    const lead = leads(c, c.exitFrame, c.exitFrame + overlap, c.entryFrame, c.entryFrame + overlap);
    if (leadClash(lead.from, lead.to)) { why = 'both songs carry a high lead estimate over the overlap (lead over lead)'; continue; }
    return {ok: true, recipe: key, key, bars, overlapFrames: overlap, preRollFrames: 0, entryDelayFrames: 0,
      automation: beatlessAutomation(overlap, c.sampleRate, side),
      info: {version: TEMPO_BRIDGE_VERSION, kind: 'beatless', key, lead, side, drumlessBars: bars},
      what: `beatless bridge over ${side === 'from' ? 'A\'s' : 'B\'s'} ${bars} measured drum-less bars (only one song has a beat during the overlap)`};
  }
  return refuse(why);
}

/** Speed shares for a total speed change: native rate (pitch moves) first, then WSOLA (pitch kept), or null. */
export function drumLoopRates(tempoChange: number): {nativeRate: number; stretch: number} | null {
  const L = TEMPO_BRIDGE_LIMITS;
  if (!(tempoChange > 0) || !Number.isFinite(tempoChange)) return null;
  const nativeRate = Math.min(L.nativeRate.max, Math.max(L.nativeRate.min, tempoChange));
  const raw = tempoChange / nativeRate, stretch = Math.abs(raw - 1) < 1e-9 ? 1 : raw;
  return stretch < L.stretch.min - 1e-9 || stretch > L.stretch.max + 1e-9 ? null : {nativeRate, stretch};
}
/** Loop input frames consumed after `output` frames (native-rate ramp over the WSOLA ramp-in). */
export function drumLoopInputAt(loop: Pick<DrumLoopInfo, 'nativeRate' | 'stretch' | 'rampFrames' | 'stretchRampFrames'>, output: number): number {
  const v = nativeRateInputAt({start: 1, end: loop.nativeRate, frames: loop.rampFrames}, output);
  return loop.stretch === 1 ? v : rampInInputAt(v, loop.stretch, {rampFrames: loop.stretchRampFrames, curve: 'linear'});
}
/** Loop automation: full loop through the ramp; equal-power overlap after B's entry with a mid-overlap bass swap. */
export function drumLoopAutomation(rampFrames: number, overlapFrames: number, sampleRate: number): {outgoing: MixAutomation; incoming: MixAutomation} {
  const fade = crossfadeAutomation(overlapFrames, sampleRate), R = rampFrames, d = R + overlapFrames, at = (t: number) => Math.round(t * overlapFrames);
  const outgoing: MixAutomation = {...neutral(d, sampleRate),
    gain: [{frame: 0, value: 1}, ...fade.outgoing.gain.map(p => ({frame: p.frame + R, value: p.value}))],
    highPassHz: [{frame: 0, value: 0}, {frame: R + at(0.5), value: 0}, {frame: R + at(0.6), value: 250}, {frame: d, value: 250}]};
  const incoming: MixAutomation = {...fade.incoming,
    lowShelfDb: [{frame: 0, value: -24}, {frame: at(0.5), value: -24}, {frame: at(0.6), value: 0}, {frame: overlapFrames, value: 0}]};
  validateMixAutomation(outgoing, sampleRate); validateMixAutomation(incoming, sampleRate);
  return {outgoing, incoming};
}

/** Drum-loop bridge: drum-heavy, low-harmony bars ending at A's exit, looped and ramped to B's tempo. */
export function planDrumLoopBridge(c: BridgeContext): BridgeOutcome {
  const L = TEMPO_BRIDGE_LIMITS, tempoChange = c.toBpm / c.fromBpm, gap = Math.abs(tempoChange - 1), key = BRIDGE_KEYS.loop;
  if (gap < L.loopGap.min || gap > L.loopGap.max) return refuse(`tempo change ${pctText(gap)} is outside the drum-loop bridge's ${pctText(L.loopGap.min)}-${pctText(L.loopGap.max)}`);
  const rates = drumLoopRates(tempoChange);
  if (!rates) return refuse(`tempo change ${pctText(gap)} needs more than native rate ${L.nativeRate.min}-${L.nativeRate.max} with WSOLA ${L.stretch.min}-${L.stretch.max}`);
  const e = songBridgeEvidence(c.inputs?.from.analysis ?? null);
  if (!e) return refuse('no measured bar evidence for A');
  const fade = Math.round(c.sampleRate * 0.01);
  let why = 'no drum-heavy, low-harmony bar of A ends at that exit';
  for (const loopBars of L.loopBars) {
    const frames = Math.round(loopBars * c.fromBarFrames), startFrame = c.exitFrame - frames;
    if (startFrame < 0) continue;
    const list = barsAt(e, startFrame, loopBars, c.fromBarFrames);
    if (!list || !list.every(b => isDrumHeavy(b, e))) continue;
    const rampInputFrames = (L.loopRampBars / loopBars) * frames;
    const rampFrames = Math.round(4 * rampInputFrames / ((1 + rates.nativeRate) * (1 + rates.stretch)));
    const stretchRampFrames = Math.round(rampFrames * (1 + rates.nativeRate) / 2);
    const shape = {...rates, rampFrames, stretchRampFrames};
    const lockErrorFrames = Math.abs(drumLoopInputAt(shape, rampFrames) - rampInputFrames) / tempoChange;
    for (const overlapBars of L.loopOverlapBars) {
      if (c.excluded?.(key, overlapBars)) continue;
      const overlap = Math.round(overlapBars * c.toBarFrames), d = rampFrames + overlap;
      const inputFrames = Math.ceil(drumLoopInputAt(shape, d)) + Math.round(c.sampleRate * 0.25);
      if (c.exitFrame < c.earliestFrame || c.exitFrame + d > c.fromFrames || c.exitFrame + fade > c.fromFrames || c.entryFrame + overlap > c.toFrames) {
        why = 'too little audio left for the loop ramp and overlap'; continue;
      }
      if ((inputFrames + d) * 2 > TIME_PITCH_LIMITS.maxSamples || rampFrames > c.sampleRate * 30 || inputFrames / c.sampleRate > TIME_PITCH_LIMITS.maxSeconds) {
        why = 'the loop render exceeds its bounded budget'; continue;
      }
      const lead = leads(c, startFrame, c.exitFrame, c.entryFrame, c.entryFrame + overlap);
      if (leadClash(lead.from, lead.to)) { why = 'both songs carry a high lead estimate (lead over lead)'; continue; }
      const loop: DrumLoopInfo = {startFrame, frames, bars: loopBars, ...rates, rampFrames, stretchRampFrames, rampInputFrames, inputFrames,
        lockErrorFrames: Math.round(lockErrorFrames * 1000) / 1000};
      return {ok: true, recipe: key, key, bars: overlapBars, overlapFrames: overlap, preRollFrames: 0, entryDelayFrames: rampFrames,
        automation: drumLoopAutomation(rampFrames, overlap, c.sampleRate),
        info: {version: TEMPO_BRIDGE_VERSION, kind: 'drum-loop', key, lead, loop,
          outgoing: {sourceStartFrame: startFrame, sourceFrames: frames + fade, frames: d}},
        what: `drum-loop bridge: A's ${loopBars} drum-heavy bar${loopBars > 1 ? 's' : ''} loop and speed up to B's tempo ` +
          `(native rate ${rates.nativeRate.toFixed(3)}, pitch moves; WSOLA ${rates.stretch.toFixed(3)}, pitch kept); B enters locked to the loop`};
    }
  }
  return refuse(why);
}

/** Filtered echo reset whose preRoll follows A's beat and whose delay and tail follow `echoTime`'s beat. */
export function echoTimeAutomation(fromBpm: number, toBpm: number, echoTime: EchoTime, sampleRate: number):
  {outgoing: MixAutomation; incoming: MixAutomation; preRollFrames: number; tailFrames: number; delayFrames: number} {
  const E = TEMPO_BRIDGE_LIMITS.echo, clamp = (b: number) => Math.min(180, Math.max(60, b));
  const aBeat = sampleRate * 60 / clamp(fromBpm), echoBeat = sampleRate * 60 / clamp(echoTime === 'b-beat' ? toBpm : fromBpm);
  const preRollFrames = Math.round(E.preRollBeats * aBeat), tailFrames = Math.round(E.tailBeats * echoBeat), delayFrames = Math.round(echoBeat / 2);
  const d = preRollFrames + tailFrames, dryFade = Math.round(sampleRate * 0.15);
  const sendFade = Math.max(1, Math.round(sampleRate * 0.01)), tailFade = Math.max(1, Math.round(sampleRate * 0.02));
  const outgoing: MixAutomation = {...neutral(d, sampleRate),
    highPassHz: [{frame: 0, value: 0}, {frame: preRollFrames, value: E.highPassHz}, {frame: d, value: E.highPassHz}],
    gain: [{frame: 0, value: 1}, {frame: preRollFrames - dryFade, value: 1}, {frame: preRollFrames, value: 0}, {frame: d, value: 0}],
    echo: {delayFrames, feedback: E.feedback, lowPassHz: Math.min(5000, sampleRate * 0.45), handoverFrame: preRollFrames,
      send: [{frame: 0, value: 0}, {frame: sendFade, value: 0.25}, {frame: preRollFrames - sendFade, value: 0.25}, {frame: preRollFrames, value: 0}, {frame: d, value: 0}],
      wet: [{frame: 0, value: 0}, {frame: sendFade, value: 1}, {frame: d - tailFade, value: 1}, {frame: d, value: 0}]}};
  const incoming: MixAutomation = {...neutral(tailFrames, sampleRate), gain: [{frame: 0, value: 0}, {frame: sendFade, value: 1}, {frame: tailFrames, value: 1}]};
  validateMixAutomation(outgoing, sampleRate); validateMixAutomation(incoming, sampleRate);
  return {outgoing, incoming, preRollFrames, tailFrames, delayFrames};
}

/** The echo reset with B's beat as the echo time (explore parameter; A's beat is the existing echo reset). */
export function planEchoTime(c: BridgeContext, echoTime: EchoTime): BridgeOutcome {
  const gap = gapOf(c), key = echoTime === 'b-beat' ? BRIDGE_KEYS.echoB : 'fallback-echo-reset';
  if (echoTime === 'b-beat' && gap < TEMPO_BRIDGE_LIMITS.tailMinGap) return refuse(`tempo change ${pctText(gap)} is too small for a distinct B-beat echo`);
  if (c.excluded?.(key, 0)) return refuse('rejected earlier for this request');
  const echo = echoTimeAutomation(c.fromBpm, c.toBpm, echoTime, c.sampleRate), start = c.exitFrame - echo.preRollFrames;
  if (start < c.earliestFrame || start < 0) return refuse('its two-beat pre-roll would start before the earliest audible frame');
  if (start + echo.outgoing.durationFrames > c.fromFrames || c.entryFrame + echo.tailFrames > c.toFrames) return refuse('too little audio left for the echo tail');
  const lead = leads(c, start, c.exitFrame, c.entryFrame, c.entryFrame + echo.tailFrames);
  return {ok: true, recipe: 'fallback-echo-reset', key, bars: 0, overlapFrames: echo.tailFrames, preRollFrames: echo.preRollFrames, entryDelayFrames: 0,
    automation: {outgoing: echo.outgoing, incoming: echo.incoming},
    info: {version: TEMPO_BRIDGE_VERSION, kind: 'echo-time', key, lead, echoTime, echoDelayFrames: echo.delayFrames},
    what: `filtered echo reset timed to ${echoTime === 'b-beat' ? 'B' : 'A'}'s beat (half-beat repeats, ${TEMPO_BRIDGE_LIMITS.echo.tailBeats}-beat tail)`};
}

/** Reverb tail: A's last two beats feed a high-passed wash; A's dry fades by the exit, where B enters. */
export function planReverbTail(c: BridgeContext): BridgeOutcome {
  const R = TEMPO_BRIDGE_LIMITS.reverb, gap = gapOf(c), key = BRIDGE_KEYS.reverb;
  if (gap < TEMPO_BRIDGE_LIMITS.tailMinGap) return refuse(`tempo change ${pctText(gap)} is small enough for a crossfade`);
  if (c.excluded?.(key, 0)) return refuse('rejected earlier for this request');
  const preRollFrames = Math.round(R.preRollBeats * c.sampleRate * 60 / c.fromBpm), tailFrames = Math.round(R.tailSeconds * c.sampleRate);
  const start = c.exitFrame - preRollFrames, d = preRollFrames + tailFrames;
  if (start < c.earliestFrame || start < 0) return refuse('its two-beat pre-roll would start before the earliest audible frame');
  if (c.exitFrame > c.fromFrames || c.entryFrame + tailFrames > c.toFrames) return refuse('too little audio left for the reverb tail');
  const tailFade = Math.max(1, Math.round(c.sampleRate * 0.01));
  // A's dry fade and wet tail are baked into the render; the lane only ends at zero (the deck's exit contract).
  const outgoing: MixAutomation = {...neutral(d, c.sampleRate), gain: [{frame: 0, value: 1}, {frame: d - tailFade, value: 1}, {frame: d, value: 0}]};
  const incoming: MixAutomation = {...neutral(tailFrames, c.sampleRate), gain: [{frame: 0, value: 0}, {frame: tailFade, value: 1}, {frame: tailFrames, value: 1}]};
  validateMixAutomation(outgoing, c.sampleRate); validateMixAutomation(incoming, c.sampleRate);
  const lead = leads(c, start, c.exitFrame, c.entryFrame, c.entryFrame + tailFrames);
  if (leadClash(lead.from, lead.to)) return refuse('both songs carry a high lead estimate (lead over lead)');
  return {ok: true, recipe: key, key, bars: 0, overlapFrames: tailFrames, preRollFrames, entryDelayFrames: 0, automation: {outgoing, incoming},
    info: {version: TEMPO_BRIDGE_VERSION, kind: 'reverb-tail', key, lead,
      reverb: {preRollFrames, tailFrames, rt60Seconds: R.rt60Seconds, highPassHz: R.highPassHz, wetDb: R.wetDb},
      outgoing: {sourceStartFrame: start, sourceFrames: preRollFrames, frames: d}},
    what: `reverb tail: A's last two beats ring out as a ${R.highPassHz} Hz high-passed wash under B's entry`};
}

// ---------------------------------------------------------------------------------------------
// Deterministic outgoing renders (used by the player, the pre-check and the offline evaluator)
// ---------------------------------------------------------------------------------------------
const check = (ok: unknown, message: string): void => { if (!ok) throw new Error(message); };
function interpolate(data: ArrayLike<number>, at: number): number {
  if (at < 0 || at > data.length - 1) return 0;
  const i = Math.floor(at), t = at - i;
  return t === 0 ? data[i]! : data[i]! * (1 - t) + (data[i + 1] ?? 0) * t;
}
function renderDrumLoop(source: MixPcm, loop: DrumLoopInfo, frames: number): Float32Array[] {
  const rate = source.sampleRate, L = loop.frames, fade = Math.round(rate * 0.01);
  check(source.channels.every(ch => ch.length >= L + fade), 'Drum-loop source is shorter than its loop and seam.');
  // Unrolled loop with 10 ms seams from the native continuation (as the finite loop's seam).
  const unrolled = source.channels.map(src => {
    const u = new Float32Array(loop.inputFrames);
    for (let i = 0; i < u.length; i++) {
      const k = i % L;
      if (k < fade) { const w = 0.5 - 0.5 * Math.cos(Math.PI * k / fade); u[i] = src[L + k]! * (1 - w) + src[k]! * w; }
      else u[i] = src[k]!;
    }
    return u;
  });
  let pitched: readonly ArrayLike<number>[] = unrolled;
  if (loop.stretch !== 1) {
    const rampIn: RampIn = {rampFrames: loop.stretchRampFrames, curve: 'linear'};
    const ready = renderTimePitch({sampleRate: rate, channels: unrolled}, {tempoRatio: loop.stretch, pitchSemitones: 0, rampIn});
    pitched = composeRampInStart(unrolled, ready, ready.mapping.outputFrames);
  }
  const ramp: NativeRateRamp = {start: 1, end: loop.nativeRate, frames: loop.rampFrames};
  check(nativeRateInputAt(ramp, frames) <= pitched[0]!.length - 1, 'Drum-loop render has too little loop input.');
  return pitched.map(w => {
    const out = new Float32Array(frames);
    for (let n = 0; n < frames; n++) out[n] = interpolate(w, nativeRateInputAt(ramp, n));
    return out;
  });
}
/** Original Schroeder/Moorer-style wash: four damped combs and two allpasses per channel. */
function renderReverbTail(source: MixPcm, info: ReverbTailInfo, frames: number): Float32Array[] {
  const rate = source.sampleRate, R = TEMPO_BRIDGE_LIMITS.reverb, pre = info.preRollFrames;
  check(source.channels.every(ch => ch.length >= pre), 'Reverb source is shorter than its pre-roll.');
  const dryFade = Math.round(rate * R.dryFadeSeconds), sendFade = Math.max(1, Math.round(rate * 0.01));
  const tailFade = Math.min(frames - pre, Math.round(rate * R.tailFadeSeconds)), wet = 10 ** (info.wetDb / 20);
  const combMs = [29.7, 37.1, 41.1, 43.7], allMs = [5.0, 1.7];
  return source.channels.map((src, c) => {
    const spread = c * Math.round(rate * 0.00053);
    const combs = combMs.map(ms => {
      const size = Math.max(1, Math.round(ms * rate / 1000) + spread);
      return {line: new Float64Array(size), at: 0, g: 10 ** (-3 * size / rate / info.rt60Seconds), lp: 0};
    });
    const alls = allMs.map(ms => ({line: new Float64Array(Math.max(1, Math.round(ms * rate / 1000) + spread)), at: 0}));
    const hp = [new Biquad(highPassCoefficients(rate, info.highPassHz)), new Biquad(highPassCoefficients(rate, info.highPassHz))];
    const out = new Float32Array(frames);
    for (let n = 0; n < frames; n++) {
      const x = n < pre ? src[n]! : 0;
      const dryGain = n < pre - dryFade ? 1 : n < pre ? 0.5 + 0.5 * Math.cos(Math.PI * (n - (pre - dryFade)) / dryFade) : 0;
      const send = n < sendFade ? n / sendFade : n < pre - sendFade ? 1 : n < pre ? (pre - n) / sendFade : 0;
      const input = hp[1]!.next(hp[0]!.next(x * send)) * 0.25;
      let y = 0;
      for (const comb of combs) {
        const delayed = comb.line[comb.at]!;
        comb.lp = 0.7 * delayed + 0.3 * comb.lp;
        comb.line[comb.at] = input + comb.g * comb.lp;
        comb.at = (comb.at + 1) % comb.line.length;
        y += delayed;
      }
      for (const a of alls) {
        const delayed = a.line[a.at]!, v = y + 0.5 * delayed;
        a.line[a.at] = v; a.at = (a.at + 1) % a.line.length;
        y = delayed - 0.5 * v;
      }
      const end = frames - n, envelope = end < tailFade ? 0.5 - 0.5 * Math.cos(Math.PI * end / tailFade) : 1;
      out[n] = (x * dryGain + wet * y) * envelope;
    }
    return out;
  });
}
/**
 * The outgoing A audio of a drum-loop bridge or reverb tail: a pure function of A's source frames
 * [outgoing.sourceStartFrame, +sourceFrames) and the plan. Refuses (throws) above A's own peak allowance
 * (A's native peak plus the WSOLA overlap margin, at least -1 dBFS, never 0 dBFS) after the level gain.
 */
export function renderBridgeOutgoing(source: MixPcm, info: TempoBridgeInfo, levelGain = 1): Float32Array[] {
  const out = info.outgoing;
  if (!out) throw new Error('This bridge has no outgoing render.');
  check([1, 2].includes(source.channels.length) && source.channels.every(ch => ch.length === out.sourceFrames) &&
    Number.isSafeInteger(out.frames) && out.frames > 0 && Number.isFinite(levelGain) && levelGain > 0 && levelGain <= 4,
  'Bridge outgoing render needs its exact source frames.');
  let rendered: Float32Array[];
  if (info.kind === 'drum-loop' && info.loop) {
    const l = info.loop, r = TEMPO_BRIDGE_LIMITS;
    check(l.nativeRate >= r.nativeRate.min - 1e-9 && l.nativeRate <= r.nativeRate.max + 1e-9 &&
      (l.stretch === 1 || l.stretch >= r.stretch.min - 1e-9 && l.stretch <= r.stretch.max + 1e-9) &&
      out.frames > l.rampFrames && l.frames + Math.round(source.sampleRate * 0.01) === out.sourceFrames,
    'Drum-loop rates or coordinates are outside tempo-bridge@1.');
    rendered = renderDrumLoop(source, l, out.frames);
  } else if (info.kind === 'reverb-tail' && info.reverb) {
    check(info.reverb.preRollFrames === out.sourceFrames && info.reverb.preRollFrames + info.reverb.tailFrames === out.frames, 'Reverb tail coordinates differ.');
    rendered = renderReverbTail(source, info.reverb, out.frames);
  } else throw new Error('This bridge has no outgoing render.');
  const limit = outgoingStretchPeakLimit(source.channels, levelGain);
  for (const ch of rendered) for (const v of ch) check(Number.isFinite(v) && Math.abs(v) * levelGain <= limit + 1e-7,
    'Bridge outgoing render exceeds its peak allowance (refused, never limited).');
  return rendered;
}

/** Player: the bridge's outgoing render as an AudioBuffer from A's native buffer (undefined when the plan has none). */
export async function prepareBridgeOutgoing(context: BaseAudioContext, from: DecodedRecording,
  plan: {readonly bridge?: TempoBridgeInfo; readonly automation: {readonly outgoing: MixAutomation}}, levelGain: number, signal?: AbortSignal): Promise<AudioBuffer | undefined> {
  const out = plan.bridge?.outgoing;
  if (!out) return undefined;
  check(!from.processed && from.buffer.sampleRate === context.sampleRate && out.frames === plan.automation.outgoing.durationFrames &&
    Number.isSafeInteger(out.sourceStartFrame) && out.sourceStartFrame >= 0 && out.sourceStartFrame + out.sourceFrames <= from.buffer.length,
  'Bridge render lacks its native A source.');
  await new Promise(resolve => setTimeout(resolve, 0));
  if (signal?.aborted) throw new Error('Bridge render cancelled.');
  const source = {sampleRate: context.sampleRate, channels: Array.from({length: from.buffer.numberOfChannels}, (_, c) =>
    from.buffer.getChannelData(c).subarray(out.sourceStartFrame, out.sourceStartFrame + out.sourceFrames))};
  const rendered = renderBridgeOutgoing(source, plan.bridge!, levelGain);
  if (signal?.aborted) throw new Error('Bridge render cancelled.');
  const buffer = context.createBuffer(rendered.length, out.frames, context.sampleRate);
  rendered.forEach((ch, c) => buffer.copyToChannel(new Float32Array(ch), c));
  return buffer;
}

// ---------------------------------------------------------------------------------------------
// Plan record field
// ---------------------------------------------------------------------------------------------
/** Optional plan-record field: which bridge, its parameters and the lead tiers (ratings separate by it). */
export interface BridgeRecord {
  readonly version: typeof TEMPO_BRIDGE_VERSION; readonly kind: BridgeKind; readonly key: string;
  readonly lead: {readonly from: LeadTier; readonly to: LeadTier};
  readonly side?: 'from' | 'to'; readonly drumlessBars?: number;
  readonly loopBars?: number; readonly nativeRate?: number; readonly stretch?: number;
  readonly echoTime?: EchoTime;
}
export function bridgeRecord(info: TempoBridgeInfo): BridgeRecord {
  return {version: info.version, kind: info.kind, key: info.key, lead: {from: info.lead.from.tier, to: info.lead.to.tier},
    ...(info.side ? {side: info.side, drumlessBars: info.drumlessBars} : {}),
    ...(info.loop ? {loopBars: info.loop.bars, nativeRate: info.loop.nativeRate, stretch: info.loop.stretch} : {}),
    ...(info.echoTime ? {echoTime: info.echoTime} : {})};
}
const TIERS: readonly string[] = ['high', 'medium', 'low', 'absent'];
export function isBridgeRecord(value: unknown): boolean {
  const r = value as BridgeRecord;
  return !!r && typeof r === 'object' && r.version === TEMPO_BRIDGE_VERSION && ['beatless', 'drum-loop', 'reverb-tail', 'echo-time'].includes(r.kind) &&
    BRIDGE_MENU_KEYS.includes(r.key) && !!r.lead && TIERS.includes(r.lead.from) && TIERS.includes(r.lead.to) &&
    (r.side === undefined || r.side === 'from' || r.side === 'to') && (r.drumlessBars === undefined || Number.isInteger(r.drumlessBars)) &&
    (r.loopBars === undefined || r.loopBars === 1 || r.loopBars === 2) &&
    (r.nativeRate === undefined || Number.isFinite(r.nativeRate) && r.nativeRate >= TEMPO_BRIDGE_LIMITS.nativeRate.min - 1e-9 && r.nativeRate <= TEMPO_BRIDGE_LIMITS.nativeRate.max + 1e-9) &&
    (r.stretch === undefined || Number.isFinite(r.stretch) && (r.stretch === 1 || r.stretch >= TEMPO_BRIDGE_LIMITS.stretch.min - 1e-9 && r.stretch <= TEMPO_BRIDGE_LIMITS.stretch.max + 1e-9)) &&
    (r.echoTime === undefined || r.echoTime === 'a-beat' || r.echoTime === 'b-beat');
}

/** Pair search: which bridge keys may plan at one exit/entry, from dossier bar evidence (the planner re-checks). */
export function bridgeCandidateKeys(gap: number, aBars: readonly {readonly startSeconds: number; readonly drumless: boolean | null; readonly kickOnsets: number; readonly lufs: number | null}[] | undefined,
  bBars: readonly {readonly startSeconds: number; readonly drumless: boolean | null; readonly lufs: number | null}[] | undefined,
  exitSeconds: number, entrySeconds: number, aBarSeconds: number, bBarSeconds: number): string[] {
  const L = TEMPO_BRIDGE_LIMITS, keys: string[] = [];
  const near = (bars: typeof bBars, at: number, n: number, barSeconds: number) => bars ? Array.from({length: n}, (_, i) =>
    bars.find(b => Math.abs(b.startSeconds - (at + i * barSeconds)) <= barSeconds / 8)) : [];
  const drumlessRun = (bars: typeof bBars, at: number, barSeconds: number) => {
    const run = near(bars, at, 4, barSeconds);
    return run.length === 4 && run.every(b => b?.drumless === true && b.lufs !== null && b.lufs >= L.audibleLufs);
  };
  if (gap >= L.beatlessGap.min && gap <= L.beatlessGap.max && (drumlessRun(aBars, exitSeconds, aBarSeconds) || drumlessRun(bBars, entrySeconds, bBarSeconds))) keys.push(BRIDGE_KEYS.beatless);
  const before = near(aBars, exitSeconds - aBarSeconds, 1, aBarSeconds)[0] as (NonNullable<typeof aBars>[number] | undefined);
  if (gap >= L.loopGap.min && gap <= L.loopGap.max && before && before.drumless === false && before.kickOnsets >= L.drumHeavy.minKickOnsets) keys.push(BRIDGE_KEYS.loop);
  // Pair search: the evidence-free tail and B-beat echo only for the large gaps the bridges are for (bounded table size).
  if (gap >= L.ladderGap.min && gap <= L.ladderGap.max) keys.push(BRIDGE_KEYS.reverb, BRIDGE_KEYS.echoB);
  return keys;
}

/** Owner-facing labels. */
export const BRIDGE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'fallback-beatless-bridge': 'Beatless bridge (not beatmatched)',
  'fallback-drum-loop-bridge': 'Drum-loop bridge (loop pitch moves)',
  'fallback-reverb-tail': 'Reverb tail (not beatmatched)',
  'fallback-echo-reset/b-beat': 'Echo reset on B\'s beat (not beatmatched)',
  'beatless-bridge': 'Beatless bridge (not beatmatched)', 'drum-loop-bridge': 'Drum-loop bridge (loop pitch moves)', 'reverb-tail': 'Reverb tail (not beatmatched)',
});
