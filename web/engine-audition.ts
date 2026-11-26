/**
 * Transition engine increment 8, part 1: the audition engine (engine-audition@1).
 *
 * The owner picks two songs (or the current deck pair). The engine lists its ranked candidate handovers for that pair
 * (the same generator and stage-1 model as the pair search, engine-candidates@1 and engine-model@2), annotated with the
 * recipe label, tempo-bridge and learning notes and the claims the evaluator will judge. One chosen candidate is then
 * built exactly as the pair search builds it (the planner's `candidate` input), its incoming render and any loop or
 * bridge render are prepared, the existing pre-check (live-mix-precheck@1) judges it, and the evaluator's own offline
 * renderer (`renderTransition`) produces the clip that the preview plays.
 *
 * Isolation: nothing here touches a SmallPlayer, its decks, its master, its rack or its phone stream tap. The engine is
 * given its own context (for buffers only), its own decoded songs and the shared, deterministic analysis cache. The
 * preview (`AuditionPreview`) plays a clip in a separate context straight to that context's destination. The live queue,
 * the live plan and the pair search table are never read or written.
 *
 * Owner rules kept: no cut is ever generated (`allowCut` is never set), stretch and WSOLA limits stay with the planner and
 * the time-pitch code (0.85-1.15), and only a PASS or WARN candidate may be played (a FAIL or unavailable candidate is
 * shown, never heard: auditioning rejected candidates is an open owner decision).
 */
import type {AudioAsset} from '../src/pack-types.js';
import type {DecodedRecording} from '../src/web-audio.js';
import type {MixAnalysis, MixPcm} from '../src/mix-analysis.js';
import {isBeatmatchedRecipe} from '../src/mix-planner.js';
import {chooseSetTransition, downbeatAt, gridAlignedAnalysis, prepareOutgoingLoop, renderPlannedMix, renderSetBlend, setBarGrid,
  setTransitionRecord, type MixPreparationRuntime, type SetBarGrid, type SetTransitionChoice} from '../src/mix-transition.js';
import {ENGINE_CANDIDATES_VERSION, type CandidateSpec} from './engine-candidates.js';
import {familyOf, ENGINE_MODEL_VERSION} from './engine-model.js';
import {scorePair, type EngineHookInput, type ScoredPair} from './engine-hooks.js';
import {armKeys, armPosterior, descriptorOfCandidate, meanTerm, defaultPriorSnapshot, type PriorSnapshot} from './engine-learning.js';
import {recipeClaims, renderTransition, RECIPE_CLAIMS_VERSION, type RecipeClaims} from './mix-evaluator.js';
import {makePrecheckWindow, routeFreeJudgedAs, PRECHECK_LIMITS, type PrecheckReport, type PrecheckRequest, type PrecheckRuntime} from './mix-precheck-data.js';
import {buildSongDossier, identityOfAsset, type SongDossier} from './song-dossier.js';
import type {TransitionPlanRecord} from './transition-policy.js';
import {BRIDGE_LABELS, BRIDGE_MENU_KEYS, prepareBridgeOutgoing} from './tempo-bridges.js';
import {recipeLabel} from './set-mode.js';
import type {SettingsStamp, TransitionSettings} from './dj-settings.js';

export const ENGINE_AUDITION_VERSION = 'engine-audition@1' as const;
export const AUDITION_LIMITS = Object.freeze({
  version: ENGINE_AUDITION_VERSION,
  /** Candidates listed: the best of each recipe family (layered styles and bridge keys count separately). */
  maxListed: 16,
  /**
   * Exits are taken from this fraction of song A onwards (an offline pair has no playhead; a set mixes out late).
   * At least 8 bars in, so every recipe has pre-roll room. Engineering choice, recorded in the S21 doc.
   */
  exitFromFraction: 0.5, minExitBar: 8,
  /** Largest clip sample the preview will play; a louder render is refused, never limited. */
  maxClipSample: 1,
});
/** Dossiers built here carry this fixed time so the same pair always gives the same list (it is not an analysis time). */
export const AUDITION_DOSSIER_AT = '1970-01-01T00:00:00.000Z';
/** First "why" line of every audition plan record: the rating came from the panel, not from a live handover. */
export const AUDITION_WHY = `Audition (${ENGINE_AUDITION_VERSION}): rated from the Studio audition panel, an offline preview of this candidate; it was not a live handover.`;

export interface AuditionSong {
  readonly asset: AudioAsset;
  /** Native decoded song (never a processed render). */
  readonly recording: DecodedRecording;
  /** Whole-song analysis (the shared MixAnalysisCache's `analyzeSong`). */
  readonly analysis: MixAnalysis;
}
export interface AuditionPair {
  readonly version: typeof ENGINE_AUDITION_VERSION;
  readonly from: AuditionSong & {readonly dossier: SongDossier; readonly grid: SetBarGrid};
  readonly to: AuditionSong & {readonly dossier: SongDossier; readonly grid: SetBarGrid};
  readonly sampleRate: number;
  /** Earliest native A frame for any candidate effect. */
  readonly earliestFrame: number;
}

const check = (ok: unknown, message: string): void => { if (!ok) throw new Error(message); };

/** Grids, dossiers and the exit floor of one offline pair. Deterministic for the same songs and analyses. */
export function makeAuditionPair(from: AuditionSong, to: AuditionSong): AuditionPair {
  check(from.asset.id !== to.asset.id || from.asset.file.sha256 !== to.asset.file.sha256, 'An audition needs two different songs.');
  check(!from.recording.processed && !to.recording.processed, 'An audition uses the native songs, never a processed render.');
  const rate = from.recording.buffer.sampleRate;
  check(to.recording.buffer.sampleRate === rate, 'An audition needs both songs at one sample rate.');
  const a = {...from, ...auditionSide(from, rate)}, b = {...to, ...auditionSide(to, rate)};
  const earliestFrame = auditionEarliestFrame(a.grid, from.recording.buffer.length);
  return {version: ENGINE_AUDITION_VERSION, from: a, to: b, sampleRate: rate, earliestFrame};
}
/** Grid and dossier of one song for offline use (audition, EMF-S23 queue suggestion); deterministic. */
export function auditionSide(song: Pick<AuditionSong, 'asset' | 'analysis'>, rate: number): {readonly grid: SetBarGrid; readonly dossier: SongDossier} {
  return {grid: setBarGrid(song.asset, song.analysis, rate),
    dossier: buildSongDossier(song.analysis, {identity: identityOfAsset(song.asset), channels: song.asset.file.channels === 1 ? 1 : 2,
      analysisMs: 0, at: AUDITION_DOSSIER_AT})};
}
/** Exit floor of an offline pair: the second half of A, and at least AUDITION_LIMITS.minExitBar bars in. */
export function auditionEarliestFrame(grid: SetBarGrid, frames: number): number {
  return Math.max(downbeatAt(grid, AUDITION_LIMITS.minExitBar), Math.round(frames * AUDITION_LIMITS.exitFromFraction));
}

export interface AuditionClaims extends RecipeClaims {
  /** The recipe the evaluator judges this candidate as (recipe-claims@3). */
  readonly judgedAs: string;
  readonly version: typeof RECIPE_CLAIMS_VERSION;
}
export interface AuditionCandidate {
  /** 1 = the engine's best modelled candidate for this pair. */
  readonly rank: number;
  readonly id: string; readonly key: string; readonly recipe: string; readonly family: string;
  readonly kind: CandidateSpec['kind'];
  /** Plain label (the Studio's recipe labels). */
  readonly label: string;
  /** 1-based A bar of the exit, A exit time and B entry time (null when the planner picks B's entry). */
  readonly exitBar: number; readonly exitSeconds: number; readonly entrySeconds: number | null;
  readonly exitSection: string | null; readonly entrySection: string | null;
  readonly overlapBars: number | null;
  readonly tempo: CandidateSpec['tempo'];
  readonly model: {readonly score: number; readonly terms: Readonly<Record<string, number>>; readonly missing: readonly string[]; readonly absent: readonly string[]};
  /** Tempo bridge label (engine increment 7), or null when this is not a bridge. */
  readonly bridge: string | null;
  /** Learned posterior-mean term (engine-learning@1, at most +-0.2) and the family arm's rating count. Annotation only. */
  readonly learning: {readonly term: number; readonly familyRatings: number; readonly priorHash: string};
  readonly claims: AuditionClaims;
  /** Plain one-line annotation for the panel. */
  readonly notes: readonly string[];
  readonly spec: CandidateSpec;
}
export interface AuditionList {
  readonly version: typeof ENGINE_AUDITION_VERSION;
  readonly versions: {readonly candidates: string; readonly model: string; readonly claims: string};
  readonly pair: {readonly fromId: string; readonly toId: string; readonly fromBpm: number; readonly toBpm: number; readonly gap: number; readonly band: string};
  readonly generated: number;
  readonly pruned: Readonly<Record<string, number>>;
  readonly beatConfident: boolean;
  readonly candidates: readonly AuditionCandidate[];
}
export interface AuditionListOptions {
  /** DJ booth settings: allowed route-free styles and max stretch narrow the generator exactly as for the live search. */
  readonly settings?: TransitionSettings;
  readonly priors?: PriorSnapshot;
  readonly limit?: number;
}

/** Claims the evaluator will judge for one candidate recipe (route-free keys map through `routeFreeJudgedAs`). */
export function auditionClaims(recipe: string, kind: CandidateSpec['kind']): AuditionClaims {
  const base = recipe.startsWith('fallback-') ? recipe.replace(/\/.*$/, '') : recipe;
  const judgedAs = kind === 'analyzed' ? base : routeFreeJudgedAs(base);
  return {...recipeClaims(judgedAs as Parameters<typeof recipeClaims>[0]), judgedAs, version: RECIPE_CLAIMS_VERSION};
}

const round = (x: number, d = 4): number => Math.round(x * 10 ** d) / 10 ** d;
/** The read-only hook input for an audition pair (shared generator and model; see engine-hooks@1). */
export function auditionHookInput(pair: AuditionPair, settings?: TransitionSettings): EngineHookInput {
  return {from: {dossier: pair.from.dossier, grid: pair.from.grid, frames: pair.from.recording.buffer.length},
    to: {dossier: pair.to.dossier, grid: pair.to.grid, frames: pair.to.recording.buffer.length}, sampleRate: pair.sampleRate,
    earliestFrame: pair.earliestFrame,
    ...(settings && (settings.allowedRecipeKeys || settings.maxStretch !== undefined) ? {settings: {
      ...(settings.allowedRecipeKeys ? {allowedRecipeKeys: settings.allowedRecipeKeys} : {}),
      ...(settings.maxStretch !== undefined ? {maxStretch: settings.maxStretch} : {})}} : {})};
}
/** Every scored candidate for the pair, best first (cuts are never generated). */
export function scoreAuditionPair(pair: AuditionPair, options: Pick<AuditionListOptions, 'settings'> = {}): ScoredPair {
  return scorePair(auditionHookInput(pair, options.settings));
}

/**
 * The ranked audition menu: the best modelled candidate of each recipe family, best first, at most `limit`. Pure and
 * deterministic for the same pair, settings and prior snapshot. Nothing is rendered or checked here.
 */
export function listAuditionCandidates(pair: AuditionPair, options: AuditionListOptions = {}): AuditionList {
  const {set, scored, policy} = scoreAuditionPair(pair, options);
  const priors = options.priors ?? defaultPriorSnapshot();
  const limit = Math.max(1, Math.min(AUDITION_LIMITS.maxListed, Math.floor(options.limit ?? AUDITION_LIMITS.maxListed)));
  const seen = new Set<string>(), picked: ScoredPair['scored'][number][] = [];
  for (const s of scored) {
    if (seen.has(s.spec.recipe)) continue;
    seen.add(s.spec.recipe); picked.push(s);
    if (picked.length >= limit) break;
  }
  const rate = pair.sampleRate;
  const candidates = picked.map((s, i): AuditionCandidate => {
    const spec = s.spec, descriptor = descriptorOfCandidate({spec}, policy.band);
    const term = round(meanTerm(priors, descriptor));
    const familyArm = armKeys(descriptor)[0]!, familyRatings = armPosterior(priors, familyArm, descriptor.context).n;
    const bridge = BRIDGE_MENU_KEYS.includes(spec.recipe) ? BRIDGE_LABELS[spec.recipe] ?? spec.recipe : null;
    const claims = auditionClaims(spec.recipe, spec.kind);
    const notes = [
      `model ${s.model.score.toFixed(3)}`,
      ...(bridge ? [`tempo bridge: ${bridge}`] : []),
      `learning ${term >= 0 ? '+' : ''}${term.toFixed(3)} (${familyRatings} rating${familyRatings === 1 ? '' : 's'} of this family)`,
      `claims: judged as ${claims.judgedAs}${claims.beatLocked ? ', beat-locked' : ', not beat-locked'}, loudness ${claims.loudness}${claims.maxDipLu !== undefined ? ` (dip at most ${claims.maxDipLu} LU)` : ''}`,
      ...(spec.tempo.stretch > 0 ? [`stretch ${(spec.tempo.stretch * 100).toFixed(1)}% (${spec.tempo.strategy})`] : []),
    ];
    return {rank: i + 1, id: spec.id, key: spec.key, recipe: spec.recipe, family: familyOf(spec.recipe), kind: spec.kind,
      label: recipeLabel(spec.recipe), exitBar: spec.exit.bar + 1, exitSeconds: round(spec.exit.frame / rate, 3),
      entrySeconds: spec.entry.frame === null ? null : round(spec.entry.frame / rate, 3), exitSection: spec.exit.section, entrySection: spec.entry.section,
      overlapBars: spec.overlapBars, tempo: spec.tempo,
      model: {score: s.model.score, terms: {...s.model.terms}, missing: [...s.model.missing], absent: [...s.model.absent]},
      bridge, learning: {term, familyRatings, priorHash: priors.hash}, claims, notes, spec};
  });
  return {version: ENGINE_AUDITION_VERSION, versions: {candidates: ENGINE_CANDIDATES_VERSION, model: ENGINE_MODEL_VERSION, claims: RECIPE_CLAIMS_VERSION},
    pair: {fromId: pair.from.asset.id, toId: pair.to.asset.id, fromBpm: round(pair.from.grid.bpm, 3), toBpm: round(pair.to.grid.bpm, 3), gap: round(policy.gap), band: policy.band},
    generated: set.candidates.length, pruned: {...set.pruned}, beatConfident: set.beatConfident, candidates};
}

export interface AuditionDeps {
  /** Context used to create render buffers only; nothing is connected or scheduled in it. */
  readonly context: BaseAudioContext;
  readonly runtime: MixPreparationRuntime;
  /** The pre-check runtime: the Worker in the browser, `inlineMixPrecheck` in Node. */
  readonly precheck: PrecheckRuntime;
  readonly settings?: TransitionSettings;
  /** Booth settings stamp carried on the plan record (and so on its rating). */
  readonly settingsStamp?: SettingsStamp;
  readonly signal?: AbortSignal;
}
export type AuditionStatus = PrecheckReport['status'] | 'refused';
export interface AuditionResult {
  readonly version: typeof ENGINE_AUDITION_VERSION;
  readonly candidateId: string;
  readonly status: AuditionStatus;
  readonly reason: string;
  /** Present unless the planner refused the exact candidate. */
  readonly report?: PrecheckReport;
  readonly record?: TransitionPlanRecord;
  /** The evaluator-render input, kept so the clip can be rendered from the same audio that was checked. */
  readonly request?: PrecheckRequest;
  readonly timing: {readonly prepareMs: number; readonly checkMs: number};
}
const nowMs = (): number => typeof performance !== 'undefined' ? performance.now() : Date.now();

/** The incoming render, mirroring the set player's preparation for each family (route-free plays native B). */
async function prepareIncoming(choice: Exclude<SetTransitionChoice, {kind: 'unavailable'}>, pair: AuditionPair, deps: AuditionDeps) {
  if (choice.kind === 'analyzed' && ['tempo-ramp', 'brake'].includes(choice.plan.recipe)) {
    const ready = await renderPlannedMix(deps.context, {buffer: {length: choice.plan.fromFrames}}, pair.to.recording, choice.plan,
      {from: pair.from.analysis, to: pair.to.analysis}, deps.signal, deps.runtime);
    return {plan: ready.plan, incoming: ready.incoming, entryFrame: ready.entryFrame};
  }
  if (choice.kind === 'analyzed' && isBeatmatchedRecipe(choice.plan.recipe)) {
    const ready = await renderSetBlend(deps.context, pair.to.recording, choice.plan, pair.to.analysis, deps.signal, deps.runtime);
    return {plan: ready.plan, incoming: ready.incoming, entryFrame: ready.entryFrame};
  }
  return {plan: choice.plan, incoming: pair.to.recording, entryFrame: choice.plan.toEntryFrame};
}

/**
 * Builds exactly one listed candidate (the planner's `candidate` input, as the pair search does), prepares its incoming,
 * loop or bridge render and runs the pre-check. Returns the plan record (manual mode, audition "why" line, booth stamp)
 * the rating attaches to. Never schedules audio. A planner refusal is `refused` and makes no render.
 */
export async function auditionCandidate(pair: AuditionPair, candidate: AuditionCandidate, deps: AuditionDeps): Promise<AuditionResult> {
  const t0 = nowMs(), spec = candidate.spec, rate = pair.sampleRate;
  const base = {version: ENGINE_AUDITION_VERSION, candidateId: candidate.id} as const;
  const choice = chooseSetTransition({
    from: {asset: pair.from.asset, analysis: pair.from.analysis, frames: pair.from.recording.buffer.length, structure: pair.from.analysis.songStructure ?? null},
    to: {asset: pair.to.asset, analysis: pair.to.analysis, frames: pair.to.recording.buffer.length, channels: pair.to.recording.buffer.numberOfChannels},
    sampleRate: rate, earliestFrame: pair.earliestFrame, boundary: {bars: 4, anchorBar: 0},
    ...(deps.settings ? {settings: deps.settings} : {}),
    candidate: {recipe: spec.recipe, exitBar: spec.exit.bar, entryFrame: spec.entry.frame, bars: spec.overlapBars, lastRung: spec.lastRung}});
  if (choice.kind === 'unavailable') return {...base, status: 'refused', reason: choice.reason, timing: {prepareMs: Math.round(nowMs() - t0), checkMs: 0}};
  let prepared: Awaited<ReturnType<typeof prepareIncoming>>, loopBuffer: AudioBuffer | undefined;
  try {
    prepared = await prepareIncoming(choice, pair, deps);
    if (prepared.plan.kind === 'mix') loopBuffer = await prepareOutgoingLoop(deps.context, pair.from.recording, prepared.plan, 1, deps.signal, deps.runtime);
    else if (prepared.plan.bridge?.outgoing) loopBuffer = await prepareBridgeOutgoing(deps.context, pair.from.recording, prepared.plan, 1, deps.signal);
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    return {...base, status: 'unavailable', reason: error instanceof Error ? error.message : String(error), timing: {prepareMs: Math.round(nowMs() - t0), checkMs: 0}};
  }
  const aNeeds = prepared.plan.automation.outgoing.durationFrames - prepared.plan.preRollFrames;
  if (prepared.plan.fromExitFrame + aNeeds > pair.from.recording.buffer.length || prepared.entryFrame + prepared.plan.overlapFrames > prepared.incoming.buffer.length)
    return {...base, status: 'unavailable', reason: 'Not enough audio for this handover.', timing: {prepareMs: Math.round(nowMs() - t0), checkMs: 0}};
  const prepareMs = Math.round(nowMs() - t0), t1 = nowMs();
  const request: PrecheckRequest = {plan: prepared.plan, from: pair.from.recording, to: pair.to.recording, incoming: prepared.incoming,
    entryFrame: prepared.entryFrame, fromGain: 1, ...(loopBuffer ? {loopBuffer} : {}),
    analysis: {from: gridAlignedAnalysis(pair.from.analysis, choice.fromGrid), to: gridAlignedAnalysis(pair.to.analysis, choice.toGrid)}};
  const report = await deps.precheck(request, deps.signal);
  const recordChoice = {...choice, plan: prepared.plan, why: [AUDITION_WHY, ...(choice.why ?? [])]} as Exclude<SetTransitionChoice, {kind: 'unavailable'}>;
  const record = setTransitionRecord(recordChoice, {id: pair.from.asset.id, sha256: pair.from.asset.file.sha256},
    {id: pair.to.asset.id, sha256: pair.to.asset.file.sha256, frames: pair.to.recording.buffer.length}, rate, 'manual', null, undefined, deps.settingsStamp);
  return {...base, status: report.status, reason: report.reason, report, record, request, timing: {prepareMs, checkMs: Math.round(nowMs() - t1)}};
}

export interface AuditionClip {
  readonly sampleRate: number;
  readonly channels: readonly Float32Array[];
  /** Clip seconds of the effect start (S), B's entry (T) and the plan end (E). */
  readonly marks: {readonly S: number; readonly T: number; readonly E: number};
  readonly peak: number;
}
/**
 * The clip: the evaluator's own offline render (`renderTransition`) over exactly the pre-check window, from the same
 * prepared audio that was checked. Plain JavaScript, not a browser graph; manual controls, the effect rack and the master
 * limiter are not in it (the plan passed the -1 dBTP ceiling to be playable). Refuses FAIL and unavailable results.
 */
export function renderAuditionClip(result: AuditionResult): AuditionClip {
  check(result.request && (result.status === 'pass' || result.status === 'warn'),
    `Only a candidate that passed the pre-check can be played (this one: ${result.status.toUpperCase()}).`);
  const window = makePrecheckWindow(result.request!);
  const input = new Map<string, MixPcm>();
  for (const stream of window.job.streams) {
    const channels = Array.from({length: stream.channels}, () => new Float32Array(stream.frames));
    for (let start = 0; start < stream.frames;) {
      const count = Math.min(stream.frames - start, Math.floor(PRECHECK_LIMITS.chunkSamples / stream.channels));
      window.copy(stream.name, start, count).forEach((copy, c) => channels[c]!.set(copy, start));
      start += count;
    }
    input.set(stream.name, {sampleRate: window.job.rate, channels});
  }
  const prepared = input.get('prepared'), loop = input.get('loop');
  const render = renderTransition(input.get('from')!, input.get('to')!, window.job.spec,
    prepared ? {audio: prepared, entryFrame: window.job.preparedEntry!, ...(loop ? {outgoingLoop: loop} : {})} : loop ? {outgoingLoop: loop} : undefined);
  let peak = 0;
  const channels = render.mix.map(data => {
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) { out[i] = data[i]!; const v = Math.abs(data[i]!); if (v > peak) peak = v; }
    return out;
  });
  check(peak <= AUDITION_LIMITS.maxClipSample, 'The clip would clip; it is refused, not limited.');
  const r = render.sampleRate;
  return {sampleRate: r, channels, marks: {S: round(render.S / r, 3), T: round(render.T / r, 3), E: round(render.E / r, 3)}, peak: round(peak, 6)};
}

/**
 * Preview owner: plays one clip in its own context, source -> gain -> that context's destination. It has no reference to
 * the live player, its master, its rack or the phone stream tap, so it cannot reach them.
 */
export class AuditionPreview {
  private voice: {readonly source: AudioBufferSourceNode; readonly gain: GainNode} | null = null;
  private endedListener: (() => void) | null = null;
  constructor(readonly context: BaseAudioContext) {}
  get playing(): boolean { return this.voice !== null; }
  /** Plays the clip from its start at `volume` (0..1). Replaces any clip already playing. */
  play(clip: AuditionClip, volume: number, onEnded?: () => void): void {
    check(clip.sampleRate === this.context.sampleRate, 'The preview context runs at a different sample rate from the clip.');
    check(Number.isFinite(volume) && volume >= 0 && volume <= 1, 'Invalid preview volume.');
    this.stop();
    const frames = clip.channels[0]?.length ?? 0;
    check(frames > 0, 'Empty clip.');
    const buffer = this.context.createBuffer(clip.channels.length, frames, clip.sampleRate);
    clip.channels.forEach((data, c) => buffer.copyToChannel(data as Float32Array<ArrayBuffer>, c));
    const source = this.context.createBufferSource(), gain = this.context.createGain();
    source.buffer = buffer;
    gain.gain.setValueAtTime(volume, this.context.currentTime);
    source.connect(gain); gain.connect(this.context.destination);
    this.voice = {source, gain};
    this.endedListener = onEnded ?? null;
    source.onended = () => { if (this.voice?.source === source) this.release(); };
    source.start(this.context.currentTime);
  }
  stop(): void {
    const voice = this.voice;
    if (!voice) return;
    try { voice.source.stop(); } catch { /* already stopped */ }
    this.release();
  }
  private release(): void {
    const voice = this.voice, ended = this.endedListener;
    this.voice = null; this.endedListener = null;
    if (!voice) return;
    voice.source.onended = null;
    try { voice.source.disconnect(); } catch { /* not connected */ }
    try { voice.gain.disconnect(); } catch { /* not connected */ }
    ended?.();
  }
}
