// EMF-S21 engine increment 7: tempo bridges and tails (tempo-bridge@1, bridge-claims@1, recipe-claims@3).
// Synthetic, original fixtures only (no real songs). Engineering checks: none of this establishes how a
// handover sounds (listening NOT TESTED).
import assert from 'node:assert/strict';
import test from 'node:test';
import {analyzeMixAudio, type MixAnalysis, type MixPcm} from '../src/mix-analysis.js';
import {chooseSetTransition, downbeatAt, EXPLORE_ROUTE_FREE_MENU, gridAlignedAnalysis, planRouteFreeTransition, setBarGrid, setTransitionRecord,
  type RouteFreePlan, type SetBarGrid} from '../src/mix-transition.js';
import type {AudioAsset} from '../src/pack-types.js';
import type {DecodedRecording} from '../src/web-audio.js';
import {judgeBridge, validBridgeMeasurements, type BridgeMeasurements} from '../web/bridge-claims.js';
import {evaluateTransition, judgeTransition, MIX_EVALUATION_THRESHOLDS, recipeClaims, RECIPE_CLAIMS_VERSION, type TransitionSpec} from '../web/mix-evaluator.js';
import {inlineMixPrecheck} from '../web/mix-precheck-inline.js';
import {routeFreeJudgedAs} from '../web/mix-precheck-data.js';
import {labelSongStructure, type SongStructure} from '../web/mix-structure.js';
import {BRIDGE_KEYS, BRIDGE_MENU_KEYS, bridgeCandidateKeys, bridgeRecord, drumLoopInputAt, drumLoopRates, isBridgeRecord, leadClash, leadPresence,
  planBeatlessBridge, planDrumLoopBridge, planReverbTail, renderBridgeOutgoing, songBridgeEvidence, TEMPO_BRIDGE_LIMITS, TEMPO_BRIDGE_VERSION,
  type BridgeContext, type TempoBridgeInfo} from '../web/tempo-bridges.js';
import {validateTransitionPlanRecord} from '../web/transition-policy.js';
import {makeMixFixture} from './helpers/mix-fixtures.js';

const SR = 16000;

/** Sectioned original song: per-bar [drums, chords, pad] levels. */
function song(bpm: number, bars: number, level: (bar: number) => [number, number, number]): MixPcm {
  const drums = makeMixFixture({bpm, bars, sampleRate: SR, chords: false}).channels[0]!;
  const chords = makeMixFixture({bpm, bars, sampleRate: SR, drums: false}).channels[0]!;
  const barFrames = 4 * 60 * SR / bpm, out = new Float32Array(drums.length);
  for (let i = 0; i < out.length; i++) {
    const [d, c, p] = level(Math.min(bars - 1, Math.floor(i / barFrames)));
    out[i] = drums[i]! * d + chords[i]! * c + p * 0.05 * Math.sin(2 * Math.PI * 330 * i / SR);
  }
  return {sampleRate: SR, channels: [out]};
}
interface Song {readonly id: string; readonly bpm: number; readonly pcm: MixPcm; readonly analysis: MixAnalysis; readonly structure: SongStructure | null;
  readonly asset: AudioAsset; readonly grid: SetBarGrid; readonly frames: number}
const cache = new Map<string, Song>();
function make(id: string, bpm: number, level: (bar: number) => [number, number, number]): Song {
  const known = cache.get(id);
  if (known) return known;
  const pcm = song(bpm, 40, level), frames = pcm.channels[0]!.length;
  const analysis = analyzeMixAudio(pcm, {generationBpm: bpm, requestedDownbeatFrame: 0}, pcm);
  const asset = {id, source_kind: 'recording', file: {sample_rate: SR, frames, sha256: id.padEnd(64, '0'), channels: 1},
    timing: {bpm, first_downbeat_frame: 0, meter: [4, 4]}} as unknown as AudioAsset;
  const s = {id, bpm, pcm, analysis, structure: labelSongStructure(analysis), asset, grid: setBarGrid(asset, analysis, SR), frames};
  cache.set(id, s);
  return s;
}
/** A (90 BPM): a 12-bar drum-less break (a sustained pad only) from bar 16. */
const breakSong = () => make('a-break', 90, b => b >= 16 && b < 28 ? [0, 0, 1.5] : [1.3, 1, 0]);
/** A (90 BPM): 12 drum-heavy, harmony-free bars from bar 16. */
const loopSong = () => make('a-loop', 90, b => b >= 16 && b < 28 ? [1.5, 0, 0.3] : [0.8, 1, 0.5]);
/** A (90 BPM): drums and chords throughout (neither a drum-less run nor a drum-heavy bar). */
const plainSong = () => make('a-plain', 90, () => [1, 1, 0]);
/** B (125 BPM): drums and chords throughout. +38.9% from A. */
const bSong = () => make('b-125', 125, () => [1, 1, 0]);

const inputsOf = (a: Song, b: Song) => ({from: {analysis: a.analysis, structure: a.structure}, to: {analysis: b.analysis, structure: b.structure}});
function plan(a: Song, b: Song, exitBar: number, only?: string, extra: {readonly exclude?: readonly string[]} = {}) {
  return planRouteFreeTransition({grid: a.grid, frames: a.frames}, {grid: b.grid, frames: b.frames}, downbeatAt(a.grid, exitBar), SR,
    {entryFrame: downbeatAt(b.grid, 8), ...(only ? {only} : {}), bridge: inputsOf(a, b), ...extra});
}
/** The route-free TransitionSpec exactly as the pre-check window builds it (before its rebase). */
const specOf = (p: RouteFreePlan): TransitionSpec => ({recipe: routeFreeJudgedAs(p.recipe), fromStartFrame: p.fromExitFrame - p.preRollFrames,
  preRollFrames: p.preRollFrames, toEntryFrame: p.toEntryFrame, tempoRatio: 1, automation: p.automation,
  ...(p.entryDelayFrames ? {entryDelayFrames: p.entryDelayFrames} : {}),
  ...(p.bridge && p.bridge.kind !== 'echo-time' ? {bridge: p.bridge} : {})}) as TransitionSpec;
function evaluate(a: Song, b: Song, p: RouteFreePlan) {
  const t0 = performance.now();
  const ev = evaluateTransition(a.pcm, b.pcm, specOf(p), {from: gridAlignedAnalysis(a.analysis, a.grid)!, to: gridAlignedAnalysis(b.analysis, b.grid)!});
  return {ev, ms: performance.now() - t0};
}
const routeFree = (p: ReturnType<typeof plan>): RouteFreePlan => {
  assert.equal(p.kind, 'route-free', p.kind === 'unavailable' ? p.reason : '');
  return p as RouteFreePlan;
};
const timings: string[] = [];

test('lead presence: vocal spans first, then the section proxy, else absent; clash only when both are supported and high', () => {
  const spans = {vocalSpans: [{startFrame: 0, endFrame: 600}]} as unknown as MixAnalysis;
  assert.deepEqual(leadPresence(spans, null, 0, 1000), {tier: 'high', source: 'vocal-spans', value: 0.6});
  assert.equal(leadPresence(spans, null, 500, 1500).tier, 'low');
  assert.equal(leadPresence(spans, null, 400, 1400).tier, 'medium');
  const structure = {sections: [{startFrame: 0, endFrame: 1000, vocal: 0.9}, {startFrame: 1000, endFrame: 2000, vocal: 0.2}]} as unknown as SongStructure;
  assert.deepEqual(leadPresence(null, structure, 0, 1000), {tier: 'high', source: 'mid-band-proxy', value: 0.9});
  assert.equal(leadPresence(null, structure, 1000, 2000).tier, 'low');
  assert.equal(leadPresence(null, structure, 500, 1500).tier, 'medium');
  assert.deepEqual(leadPresence(null, null, 0, 1000), {tier: 'absent', source: 'none', value: null});
  assert.equal(leadPresence(null, structure, 5000, 6000).tier, 'absent');
  const t = (tier: 'high' | 'medium' | 'low' | 'absent') => ({tier, source: 'none' as const, value: null});
  assert.equal(leadClash(t('high'), t('high')), true);
  assert.equal(leadClash(t('high'), t('medium')), false);
  assert.equal(leadClash(t('absent'), t('high')), null, 'unsupported is unjudged, never a pass claim');
});

test('drum-loop rates: native rate stays in 0.8-1.25 and WSOLA in 0.85-1.15; beyond both the loop refuses', () => {
  assert.deepEqual(drumLoopRates(125 / 90), {nativeRate: 1.25, stretch: 125 / 90 / 1.25});
  assert.deepEqual(drumLoopRates(1.2), {nativeRate: 1.2, stretch: 1});
  assert.ok(drumLoopRates(1.25 * 1.15));
  assert.equal(drumLoopRates(1.25 * 1.15 + 0.001), null);
  assert.ok(drumLoopRates(0.8 * 0.85));
  assert.equal(drumLoopRates(0.8 * 0.85 - 0.001), null);
  assert.equal(drumLoopRates(0), null); assert.equal(drumLoopRates(Number.NaN), null);
  for (let x = 0.6; x <= 1.5; x += 0.0125) {
    const r = drumLoopRates(x);
    if (!r) continue;
    assert.ok(r.nativeRate >= 0.8 && r.nativeRate <= 1.25, String(x));
    assert.ok(r.stretch === 1 || r.stretch >= 0.85 - 1e-9 && r.stretch <= 1.15 + 1e-9, String(x));
    assert.ok(Math.abs(r.nativeRate * r.stretch - x) < 1e-9);
  }
  // Limits are the existing time-stretch bounds, unchanged.
  assert.deepEqual(TEMPO_BRIDGE_LIMITS.stretch, {min: 0.85, max: 1.15});
  assert.deepEqual(TEMPO_BRIDGE_LIMITS.nativeRate, {min: 0.8, max: 1.25});
});

test('measured bar evidence: the break reads drum-less, the loop bars drum-heavy, the plain song neither', () => {
  const brk = songBridgeEvidence(breakSong().analysis)!, lp = songBridgeEvidence(loopSong().analysis)!, plain = songBridgeEvidence(plainSong().analysis)!;
  const barOf = (s: Song, frame: number) => Math.round(frame / s.grid.barFrames);
  assert.ok(brk.bars.filter(b => barOf(breakSong(), b.frame) >= 16 && barOf(breakSong(), b.frame) < 28).every(b => b.drumless === true && b.audible));
  assert.ok(brk.bars.filter(b => barOf(breakSong(), b.frame) < 15).every(b => b.drumless === false));
  assert.ok(lp.bars.filter(b => barOf(loopSong(), b.frame) >= 17 && barOf(loopSong(), b.frame) < 28).every(b => b.kickOnsets >= 3 && b.attacks >= 4 && b.harmonic <= lp.harmonicMedian));
  assert.ok(plain.bars.every(b => b.drumless !== true));
  assert.equal(songBridgeEvidence(null), null);
  assert.equal(songBridgeEvidence({cueFeatures: []} as unknown as MixAnalysis), null, 'evidence is never invented');
});

test('beatless bridge: 90 -> 125 BPM over A\'s measured drum-less break passes its own claims', () => {
  const a = breakSong(), b = bSong(), p = routeFree(plan(a, b, 16, BRIDGE_KEYS.beatless));
  assert.equal(p.recipe, 'fallback-beatless-bridge');
  assert.equal(p.bridge?.kind, 'beatless'); assert.equal(p.bridge?.side, 'from'); assert.equal(p.bridge?.drumlessBars, 8);
  assert.equal(p.bars, 8); assert.equal(p.overlapFrames, Math.round(8 * a.grid.barFrames));
  assert.match(p.reason, /beatless bridge over A's 8 measured drum-less bars/);
  const {ev, ms} = evaluate(a, b, p);
  timings.push(`beatless render+check ${ms.toFixed(0)} ms`);
  assert.equal(ev.claims, RECIPE_CLAIMS_VERSION); assert.equal(ev.recipe, 'beatless-bridge');
  assert.notEqual(ev.verdict, 'fail', JSON.stringify(ev.flags));
  const m = ev.measurements!.bridge!;
  assert.ok(validBridgeMeasurements(m));
  assert.equal(m.drumlessOnsetsPerBar, 0);
  assert.ok(m.dipUnderQuieterLu! <= TEMPO_BRIDGE_LIMITS.maxDipLu && m.riseOverLouderLu! <= TEMPO_BRIDGE_LIMITS.maxRiseLu);
  assert.ok(ev.measurements!.truePeakDbtp! < MIX_EVALUATION_THRESHOLDS.truePeakDbtp.fail);
});

test('drum-loop bridge: A\'s drum-heavy bars loop, ramp to 125 BPM and lock B\'s kicks', () => {
  const a = loopSong(), b = bSong(), p = routeFree(plan(a, b, 24, BRIDGE_KEYS.loop));
  const loop = p.bridge!.loop!;
  assert.equal(p.recipe, 'fallback-drum-loop-bridge'); assert.equal(p.bridge?.kind, 'drum-loop');
  assert.equal(loop.bars, 2); assert.equal(loop.nativeRate, 1.25); assert.ok(Math.abs(loop.stretch - b.grid.bpm / a.grid.bpm / 1.25) < 1e-12);
  assert.equal(p.entryDelayFrames, loop.rampFrames, 'B enters when the speed ramp ends');
  assert.equal(loop.startFrame + loop.frames, p.fromExitFrame);
  assert.equal(p.bridge!.outgoing!.frames, p.automation.outgoing.durationFrames);
  // Whole loops are consumed during the ramp, so B enters on a loop downbeat (rounding only).
  assert.ok(Math.abs(drumLoopInputAt(loop, loop.rampFrames) - loop.rampInputFrames) < 2);
  assert.ok(loop.lockErrorFrames < 2);
  const {ev, ms} = evaluate(a, b, p);
  timings.push(`drum-loop render+check ${ms.toFixed(0)} ms`);
  assert.notEqual(ev.verdict, 'fail', JSON.stringify(ev.flags));
  const m = ev.measurements!.bridge!;
  assert.equal(m.ratesOk, true);
  assert.ok(m.lockErrorMs !== null && m.lockErrorMs <= TEMPO_BRIDGE_LIMITS.lockMaxMs, JSON.stringify(m));
  assert.ok(m.lockCorrelation !== null && m.lockCorrelation >= TEMPO_BRIDGE_LIMITS.lockMinCorrelation, JSON.stringify(m));
  assert.equal(ev.measurements!.beatPhase.judged, true, 'B\'s beats are judged against the mapped loop grid');
  assert.ok(ev.measurements!.beatPhase.maxError! < MIX_EVALUATION_THRESHOLDS.beatPhase.warn);
});

test('reverb tail and B-beat echo: planned for a large gap, each with its own record fields', () => {
  const a = loopSong(), b = bSong();
  const tail = routeFree(plan(a, b, 24, BRIDGE_KEYS.reverb));
  assert.equal(tail.recipe, 'fallback-reverb-tail'); assert.equal(tail.bridge?.kind, 'reverb-tail');
  assert.equal(tail.bridge!.outgoing!.sourceStartFrame, tail.fromExitFrame - tail.preRollFrames);
  const {ev, ms} = evaluate(a, b, tail);
  timings.push(`reverb-tail render+check ${ms.toFixed(0)} ms`);
  assert.equal(ev.recipe, 'reverb-tail');
  const m = ev.measurements!.bridge!;
  assert.ok(m.tailBelowBDb! >= TEMPO_BRIDGE_LIMITS.reverb.minBelowBDb && m.tailLowShare! <= TEMPO_BRIDGE_LIMITS.reverb.maxLowShare, JSON.stringify(m));
  assert.ok(!ev.flags.some(f => f.metric.startsWith('bridge')), JSON.stringify(ev.flags));
  assert.ok(ev.measurements!.truePeakDbtp! < MIX_EVALUATION_THRESHOLDS.truePeakDbtp.fail);

  const echo = routeFree(plan(breakSong(), b, 16, BRIDGE_KEYS.echoB));
  assert.equal(echo.recipe, 'fallback-echo-reset'); assert.equal(echo.echoTime, 'b-beat');
  assert.equal(echo.bridge?.key, BRIDGE_KEYS.echoB);
  assert.equal(echo.bridge?.echoDelayFrames, Math.round(SR * 60 / 125 / 2), 'half-beat repeats on B\'s beat');
  assert.equal(echo.automation.outgoing.echo?.delayFrames, echo.bridge?.echoDelayFrames);
  // The echo stays judged as the echo reset (its existing claims); it carries no bridge render.
  assert.equal(routeFreeJudgedAs(echo.recipe), 'echo-out'); assert.equal(specOf(echo).bridge, undefined);
  assert.deepEqual(bridgeRecord(echo.bridge!), {version: TEMPO_BRIDGE_VERSION, kind: 'echo-time', key: BRIDGE_KEYS.echoB,
    lead: {from: echo.bridge!.lead.from.tier, to: echo.bridge!.lead.to.tier}, echoTime: 'b-beat'});
});

test('refusals: without a drum-less run or a loopable bar no bridge is offered and nothing falls back to a cut', () => {
  const a = plainSong(), b = bSong();
  for (const key of [BRIDGE_KEYS.beatless, BRIDGE_KEYS.loop]) {
    const p = plan(a, b, 24, key);
    assert.equal(p.kind, 'unavailable', key);
  }
  // The deterministic ladder at the same gap plans something else (never a bridge, never a cut).
  const ladder = routeFree(plan(a, b, 24));
  assert.ok(!([BRIDGE_KEYS.beatless, BRIDGE_KEYS.loop] as string[]).includes(ladder.bridge?.key ?? ''), ladder.recipe);
  assert.notEqual(ladder.recipe, 'fallback-cut');
  // Without bridge inputs no bridge is planned at all.
  const none = planRouteFreeTransition({grid: a.grid, frames: a.frames}, {grid: b.grid, frames: b.frames}, downbeatAt(a.grid, 16), SR,
    {entryFrame: downbeatAt(b.grid, 8), only: BRIDGE_KEYS.beatless});
  assert.equal(none.kind, 'unavailable');
  // The evidence-gated ladder on the break song does take the beatless bridge for this gap.
  const brk = routeFree(plan(breakSong(), b, 16, undefined, {exclude: ['fallback-layered-entry']}));
  assert.ok(brk.bridge?.kind === 'beatless' || brk.layered, brk.recipe);
});

test('bridge planners refuse outside their gaps, without evidence, on lead over lead and when excluded', () => {
  const a = breakSong(), l = loopSong(), b = bSong();
  const ctx = (from: Song, fromBpm: number, toBpm: number, exitBar: number, extra: Partial<BridgeContext> = {}): BridgeContext => ({
    fromBpm, fromBarFrames: 4 * 60 * SR / fromBpm, toBpm, toBarFrames: 4 * 60 * SR / toBpm,
    exitFrame: downbeatAt(from.grid, exitBar), entryFrame: downbeatAt(b.grid, 8), fromFrames: from.frames, toFrames: b.frames,
    sampleRate: SR, earliestFrame: 0, inputs: inputsOf(from, b), ...extra});
  const reason = (o: ReturnType<typeof planBeatlessBridge>) => o.ok ? 'ok' : o.reason;
  assert.ok(planBeatlessBridge(ctx(a, 90, 125, 16)).ok);
  assert.match(reason(planBeatlessBridge(ctx(a, 90, 135, 16))), /outside the beatless bridge's 8%-42%/);
  assert.match(reason(planBeatlessBridge(ctx(a, 90, 95, 16))), /outside/);
  assert.match(reason(planBeatlessBridge(ctx(a, 90, 125, 16, {inputs: null}))), /no measured bar evidence/);
  assert.match(reason(planBeatlessBridge(ctx(a, 90, 125, 4))), /drum-less run/);
  assert.equal(planBeatlessBridge(ctx(a, 90, 125, 16, {excluded: () => true})).ok, false);
  assert.ok(planDrumLoopBridge(ctx(l, 90, 125, 24)).ok);
  assert.match(reason(planDrumLoopBridge(ctx(l, 90, 100, 24))), /outside the drum-loop bridge's 17%-42%/);
  assert.match(reason(planDrumLoopBridge(ctx(l, 90, 130, 24))), /outside/);
  assert.match(reason(planDrumLoopBridge(ctx(a, 90, 125, 16))), /drum-heavy/);
  // A high lead on both sides refuses (vocal spans cover both overlaps).
  const sung = (x: MixAnalysis, frames: number) => ({...x, vocalSpans: [{startFrame: 0, endFrame: frames}]}) as MixAnalysis;
  const clash = {from: {analysis: sung(a.analysis, a.frames), structure: a.structure}, to: {analysis: sung(b.analysis, b.frames), structure: b.structure}};
  assert.match(reason(planBeatlessBridge(ctx(a, 90, 125, 16, {inputs: clash}))), /lead over lead/);
  assert.match(reason(planReverbTail(ctx(a, 90, 125, 16, {inputs: clash}))), /lead over lead/);
  assert.match(reason(planReverbTail(ctx(a, 90, 91, 16))), /small enough for a crossfade/);
  assert.match(reason(planReverbTail(ctx(a, 90, 125, 0))), /pre-roll/);
});

test('bridge claims: missing evidence, a beat on the drum-less side, a loose lock, a loud tail and lead over lead fail', () => {
  const base: BridgeMeasurements = {version: 'bridge-claims@1', kind: 'beatless', riseOverLouderLu: 0, dipUnderQuieterLu: 1, drumlessOnsetsPerBar: 0,
    lockErrorMs: null, lockCorrelation: null, tailBelowBDb: null, tailLowShare: null, ratesOk: true, leadClash: false};
  assert.deepEqual(judgeBridge('beatless', base), []);
  assert.equal(judgeBridge('beatless', undefined)[0]!.metric, 'bridgeEvidence');
  assert.equal(judgeBridge('drum-loop', base)[0]!.metric, 'bridgeEvidence', 'a mismatched kind is missing evidence');
  assert.equal(judgeBridge('beatless', {...base, drumlessOnsetsPerBar: 3})[0]!.metric, 'bridgeBeatOverlap');
  assert.equal(judgeBridge('beatless', {...base, drumlessOnsetsPerBar: null})[0]!.metric, 'bridgeEvidence');
  const loop = {...base, kind: 'drum-loop' as const, drumlessOnsetsPerBar: null, lockErrorMs: 5, lockCorrelation: 0.6};
  assert.deepEqual(judgeBridge('drum-loop', loop), []);
  assert.equal(judgeBridge('drum-loop', {...loop, lockErrorMs: 40})[0]!.metric, 'bridgeLock');
  assert.equal(judgeBridge('drum-loop', {...loop, lockCorrelation: 0.1})[0]!.metric, 'bridgeLock');
  assert.equal(judgeBridge('drum-loop', {...loop, ratesOk: false})[0]!.metric, 'bridgeRate');
  const tail = {...base, kind: 'reverb-tail' as const, drumlessOnsetsPerBar: null, tailBelowBDb: 12, tailLowShare: 0.05};
  assert.deepEqual(judgeBridge('reverb-tail', tail), []);
  assert.equal(judgeBridge('reverb-tail', {...tail, tailBelowBDb: 3})[0]!.metric, 'bridgeTail');
  assert.equal(judgeBridge('reverb-tail', {...tail, tailLowShare: 0.5})[0]!.metric, 'bridgeTail');
  assert.equal(judgeBridge('beatless', {...base, leadClash: true})[0]!.metric, 'bridgeLead');
  assert.equal(validBridgeMeasurements({...base, riseOverLouderLu: Number.NaN}), false);
  // Through the evaluator: recipe claims declare the bridge, the dip is bounded and the true-peak ceiling is unchanged.
  assert.equal(RECIPE_CLAIMS_VERSION, 'recipe-claims@3');
  for (const r of ['beatless-bridge', 'drum-loop-bridge', 'reverb-tail'] as const) {
    assert.deepEqual(recipeClaims(r), {beatLocked: false, loudness: 'dip', maxDipLu: 6, bridge: r === 'beatless-bridge' ? 'beatless' : r === 'drum-loop-bridge' ? 'drum-loop' : 'reverb-tail'});
  }
  assert.deepEqual(MIX_EVALUATION_THRESHOLDS.truePeakDbtp, {warn: -1, fail: 0});
  const m = {truePeakDbtp: -6, loudness: {momentaryMaxUpLu: 0, momentaryMaxDownLu: -1, shortTermMaxUpLu: 0, shortTermMaxDownLu: -1},
    lowBuildUp: {maxDb: null, band: null}, beatPhase: {maxError: null, meanError: null, beats: 0, judged: false, reason: 'x'},
    boundaryFlux: {excessDb: null, atFrame: null, judged: false}, sampleJumpRatio: 1, silenceGapMs: 0, stereoCorrelation: null};
  assert.equal(judgeTransition('beatless-bridge', m).verdict, 'fail', 'a bridge recipe without bridge evidence fails');
  assert.equal(judgeTransition('beatless-bridge', {...m, bridge: base}).verdict, 'pass');
  assert.equal(judgeTransition('beatless-bridge', {...m, bridge: base, truePeakDbtp: 0.2}).verdict, 'fail', 'no new true-peak loophole');
  assert.equal(judgeTransition('beatless-bridge', {...m, bridge: {...base, dipUnderQuieterLu: 7}}).verdict, 'fail', 'the declared 6 LU dip bounds the bridge');
});

test('true peak: a bridge render above A\'s own peak allowance is refused, never limited', () => {
  const l = loopSong(), b = bSong(), p = routeFree(plan(l, b, 24, BRIDGE_KEYS.reverb));
  const out = p.bridge!.outgoing!;
  const slice = (pcm: MixPcm) => ({sampleRate: SR, channels: pcm.channels.map(c => c.slice(out.sourceStartFrame, out.sourceStartFrame + out.sourceFrames))});
  assert.equal(renderBridgeOutgoing(slice(l.pcm), p.bridge!, 1)[0]!.length, out.frames);
  const hot = {sampleRate: SR, channels: [Float32Array.from({length: out.sourceFrames}, (_, i) => (i % 40 < 20 ? 0.98 : -0.98))]};
  assert.throws(() => renderBridgeOutgoing(hot, p.bridge!, 2), /peak allowance/);
  assert.throws(() => renderBridgeOutgoing({sampleRate: SR, channels: [new Float32Array(out.sourceFrames - 1)]}, p.bridge!), /exact source frames/);
  const bad: TempoBridgeInfo = {...p.bridge!, kind: 'drum-loop', loop: {...routeFree(plan(l, b, 24, BRIDGE_KEYS.loop)).bridge!.loop!, nativeRate: 1.3}};
  assert.throws(() => renderBridgeOutgoing(slice(l.pcm), bad), /./);
});

test('plan record: the bridge field validates; set-mode records name the recipe and its parameters', () => {
  const l = loopSong(), b = bSong(), p = routeFree(plan(l, b, 24, BRIDGE_KEYS.loop));
  const record = bridgeRecord(p.bridge!);
  assert.equal(record.kind, 'drum-loop'); assert.equal(record.loopBars, 2); assert.equal(record.nativeRate, 1.25);
  assert.ok(isBridgeRecord(record));
  assert.equal(isBridgeRecord({...record, nativeRate: 1.3}), false, 'native rate outside 0.8-1.25');
  assert.equal(isBridgeRecord({...record, stretch: 1.2}), false, 'WSOLA outside 0.85-1.15');
  assert.equal(isBridgeRecord({...record, key: 'fallback-cut'}), false);
  assert.equal(isBridgeRecord({...record, lead: {from: 'loud', to: 'low'}}), false);
  const choice = {kind: 'route-free', plan: p, fromGrid: l.grid, toGrid: b.grid, exitBar: 24, why: ['synthetic'], rejected: [], notes: []} as never;
  const full = setTransitionRecord(choice, {id: l.id, sha256: l.asset.file.sha256}, {id: b.id, sha256: b.asset.file.sha256, frames: b.frames}, SR, 'explore', 7);
  const valid = validateTransitionPlanRecord(JSON.parse(JSON.stringify(full)));
  assert.equal(valid.recipe, 'fallback-drum-loop-bridge');
  assert.deepEqual(valid.bridge, record);
  assert.throws(() => validateTransitionPlanRecord({...full, bridge: {...record, version: 'tempo-bridge@0'}}));
});

test('explore menu and candidate keys: the bridges join the seeded menu; dossier keys need their evidence', () => {
  for (const key of BRIDGE_MENU_KEYS) assert.ok(EXPLORE_ROUTE_FREE_MENU.includes(key), key);
  const bar = (startSeconds: number, drumless: boolean, kickOnsets = 0) => ({startSeconds, drumless, kickOnsets, lufs: -20});
  const drumless = Array.from({length: 8}, (_, i) => bar(10 + 2 * i, true));
  const drummy = Array.from({length: 8}, (_, i) => bar(10 + 2 * i, false, 4));
  assert.deepEqual(bridgeCandidateKeys(0.3, drumless, undefined, 10, 0, 2, 2), [BRIDGE_KEYS.beatless, BRIDGE_KEYS.reverb, BRIDGE_KEYS.echoB]);
  assert.deepEqual(bridgeCandidateKeys(0.3, drummy, undefined, 14, 0, 2, 2), [BRIDGE_KEYS.loop, BRIDGE_KEYS.reverb, BRIDGE_KEYS.echoB]);
  assert.deepEqual(bridgeCandidateKeys(0.1, drumless, undefined, 10, 0, 2, 2), [BRIDGE_KEYS.beatless]);
  assert.deepEqual(bridgeCandidateKeys(0.1, drummy, undefined, 14, 0, 2, 2), []);
  assert.deepEqual(bridgeCandidateKeys(0.5, drumless, drumless, 10, 10, 2, 2), []);
});

test('set mode: the full chooser offers a bridge only with evidence and its pre-check runs on the actual render', async () => {
  const b = bSong();
  const choose = (a: Song, exitBar: number, exclude: string[] = []) => chooseSetTransition({
    from: {asset: a.asset, analysis: a.analysis, frames: a.frames, structure: a.structure},
    to: {asset: b.asset, analysis: b.analysis, frames: b.frames, channels: 1}, sampleRate: SR,
    earliestFrame: downbeatAt(a.grid, exitBar - 1), boundary: {bars: 4, anchorBar: 0}, exclude});
  const plainChoice = choose(plainSong(), 24);
  assert.ok(plainChoice.kind === 'unavailable' || !(plainChoice.kind === 'route-free' && ([BRIDGE_KEYS.beatless, BRIDGE_KEYS.loop] as string[]).includes(plainChoice.plan.bridge?.key ?? '')));
  // Pre-check of a drum-loop plan through the same window, worker validation and status rules as the page.
  const l = loopSong(), p = routeFree(plan(l, b, 24, BRIDGE_KEYS.loop));
  const buffer = (ch: Float32Array[]): AudioBuffer => ({sampleRate: SR, length: ch[0]!.length, numberOfChannels: ch.length,
    getChannelData: (i: number) => ch[i]!, duration: ch[0]!.length / SR}) as AudioBuffer;
  const recA: DecodedRecording = {asset: l.asset, buffer: buffer(l.pcm.channels as Float32Array[])};
  const recB: DecodedRecording = {asset: b.asset, buffer: buffer(b.pcm.channels as Float32Array[])};
  const out = p.bridge!.outgoing!;
  const t0 = performance.now();
  const rendered = renderBridgeOutgoing({sampleRate: SR, channels: l.pcm.channels.map(c => c.subarray(out.sourceStartFrame, out.sourceStartFrame + out.sourceFrames))}, p.bridge!);
  const report = await inlineMixPrecheck({plan: p, from: recA, to: recB, incoming: recB, entryFrame: p.toEntryFrame, fromGain: 1, loopBuffer: buffer(rendered),
    analysis: {from: gridAlignedAnalysis(l.analysis, l.grid), to: gridAlignedAnalysis(b.analysis, b.grid)}});
  timings.push(`drum-loop player render + inline pre-check ${(performance.now() - t0).toFixed(0)} ms`);
  assert.notEqual(report.status, 'unavailable', report.reason);
  assert.notEqual(report.status, 'fail', JSON.stringify(report.evaluation?.flags));
  assert.equal(report.evaluation?.measurements?.bridge?.kind, 'drum-loop');
  // Without its prepared render the pre-check refuses (it never judges a different audio path).
  const missing = await inlineMixPrecheck({plan: p, from: recA, to: recB, incoming: recB, entryFrame: p.toEntryFrame, fromGain: 1, analysis: {from: null, to: null}});
  assert.equal(missing.status, 'unavailable');
});

test('timings (engineering only)', t => {
  for (const line of timings) t.diagnostic(line);
  assert.ok(timings.length >= 3);
});
