/**
 * Transition engine increment 8, part 2: read-only S24 hooks (engine-hooks@1).
 *
 * Later code (S24 teaser cues and sweetening) can ask the engine which candidate it would pick for a pair and where the
 * section, teaser and sweetening opportunities are, without scheduling, rendering or changing anything. Every function
 * here is pure: it reads dossiers, grids or an existing pair-search table and returns plain data stamped
 * `schedules: false`. Nothing in the player or the Studio calls these automatically; S22's `teaser-cue` intent stays
 * refused as not-wired until S24.
 *
 * The opportunity rules are engineering heuristics over the analysed sections (heuristic labels), not musical claims.
 */
import type {SetBarGrid} from '../src/mix-transition.js';
import {generateCandidates, type CandidateSet, type CandidateSpec} from './engine-candidates.js';
import {modelScore, type ModelScore} from './engine-model.js';
import type {PairPlanTable} from './engine-search.js';
import type {DossierSection, SongDossier} from './song-dossier.js';
import {tempoGapPolicy, type TempoGapDecision} from './transition-policy.js';

export const ENGINE_HOOKS_VERSION = 'engine-hooks@1' as const;
export const ENGINE_HOOK_LIMITS = Object.freeze({version: ENGINE_HOOKS_VERSION, teaserSources: 3, teaserWindows: 3, impactCues: 3});

export interface EngineHookSide {readonly dossier: SongDossier; readonly grid: SetBarGrid; readonly frames: number}
export interface EngineHookInput {
  readonly from: EngineHookSide;
  readonly to: EngineHookSide;
  readonly sampleRate: number;
  /** Earliest native A frame for any effect. */
  readonly earliestFrame: number;
  /** Booth narrowing, exactly as the generator takes it. */
  readonly settings?: {readonly allowedRecipeKeys?: readonly string[]; readonly maxStretch?: number};
}
export interface ScoredSpec {readonly spec: CandidateSpec; readonly model: ModelScore}
export interface ScoredPair {readonly set: CandidateSet; readonly scored: readonly ScoredSpec[]; readonly policy: TempoGapDecision}

/** Generator plus stage-1 model, best first (score, then key). Cuts are never generated. Pure and deterministic. */
export function scorePair(input: EngineHookInput): ScoredPair {
  const s = input.settings;
  const set = generateCandidates({from: input.from, to: input.to, sampleRate: input.sampleRate, earliestFrame: input.earliestFrame,
    ...(s && (s.allowedRecipeKeys || s.maxStretch !== undefined) ? {settings: {
      ...(s.allowedRecipeKeys ? {allowedRecipeKeys: s.allowedRecipeKeys} : {}), ...(s.maxStretch !== undefined ? {maxStretch: s.maxStretch} : {})}} : {})});
  const scored = set.candidates.filter(spec => spec.kind !== 'cut').map(spec => ({spec, model: modelScore(spec, {from: input.from.dossier, to: input.to.dossier,
    sampleRate: input.sampleRate, fromBarFrames: input.from.grid.barFrames, toBarFrames: input.to.grid.barFrames, previousFamily: null})}))
    .sort((x, y) => y.model.score - x.model.score || x.spec.key.localeCompare(y.spec.key));
  return {set, scored, policy: tempoGapPolicy(input.from.grid.bpm, input.to.grid.bpm, {beatConfident: set.beatConfident}, s?.maxStretch)};
}

export interface HookCandidate {
  readonly id: string; readonly key: string; readonly recipe: string; readonly kind: CandidateSpec['kind'];
  /** 1-based A exit bar and seconds; B entry seconds when the candidate fixes it. */
  readonly exitBar: number; readonly exitSeconds: number; readonly entrySeconds: number | null;
  readonly overlapBars: number | null;
  readonly modelScore: number;
  /** `modelled` (stage 1 only) or the pair-search status when read from a table. */
  readonly status: 'modelled' | 'checked-pass' | 'checked-warn';
  readonly final: number | null;
}
export interface HookSection {
  readonly startSeconds: number; readonly endSeconds: number; readonly startBar: number; readonly bars: number;
  /** Measured label, else the heuristic guess, else null. */
  readonly label: string | null; readonly labelled: boolean;
  readonly energy: number; readonly confidence: number;
}
export interface TeaserOpportunities {
  /** S22 `teaser-cue` stays refused (not-wired) until S24; this is data for it. */
  readonly intent: 'not-wired';
  /** B sections a teaser could quote: drops, else sections at or above B's median energy; loudest first. */
  readonly sources: readonly HookSection[];
  /** A sections between the earliest effect and the best exit where a teaser could sit: breakdowns/builds or quieter sections. */
  readonly windows: readonly HookSection[];
}
export interface SweetenOpportunities {
  /** Seconds in A where echo/reverb sweetening would end A (the best exit), or null. */
  readonly exitSeconds: number | null;
  /** Seconds in B where a riser would resolve and an impact could land (the best entry when known). */
  readonly entrySeconds: number | null;
  /** B entry cues marked as section boundaries: other impact-on-downbeat candidates. */
  readonly impactCues: readonly number[];
}
export interface EngineOpportunities {
  readonly version: typeof ENGINE_HOOKS_VERSION;
  /** Always false: nothing here schedules, renders or changes the queue. */
  readonly schedules: false;
  readonly best: HookCandidate | null;
  readonly candidates: number;
  readonly sections: {readonly from: readonly HookSection[]; readonly to: readonly HookSection[]};
  readonly teaser: TeaserOpportunities;
  readonly sweeten: SweetenOpportunities;
}

const round3 = (x: number): number => Math.round(x * 1000) / 1000;
const sectionOf = (s: DossierSection): HookSection => ({startSeconds: round3(s.startSeconds), endSeconds: round3(s.endSeconds), startBar: s.startBar, bars: s.bars,
  label: s.label ?? s.guess ?? null, labelled: s.label !== null, energy: round3(s.energy), confidence: round3(s.confidence)});
const hookOf = (spec: CandidateSpec, rate: number, model: number, status: HookCandidate['status'], final: number | null): HookCandidate => ({
  id: spec.id, key: spec.key, recipe: spec.recipe, kind: spec.kind, exitBar: spec.exit.bar + 1, exitSeconds: round3(spec.exit.frame / rate),
  entrySeconds: spec.entry.frame === null ? null : round3(spec.entry.frame / rate), overlapBars: spec.overlapBars, modelScore: model, status, final});

/** Opportunities from dossiers alone (best = the best stage-1 model candidate). */
function opportunities(from: SongDossier, to: SongDossier, best: HookCandidate | null, count: number, earliestSeconds: number): EngineOpportunities {
  const a = from.sections.map(sectionOf), b = to.sections.map(sectionOf);
  const median = to.structure.medianEnergy;
  const sources = b.filter(s => s.label === 'drop' || (median !== null && s.energy >= median))
    .sort((x, y) => (y.label === 'drop' ? 1 : 0) - (x.label === 'drop' ? 1 : 0) || y.energy - x.energy || x.startSeconds - y.startSeconds)
    .slice(0, ENGINE_HOOK_LIMITS.teaserSources);
  const aMedian = from.structure.medianEnergy, until = best?.exitSeconds ?? Infinity;
  const windows = a.filter(s => s.startSeconds >= earliestSeconds && s.endSeconds <= until
      && (s.label === 'breakdown' || s.label === 'build' || (aMedian !== null && s.energy < aMedian)))
    .slice(0, ENGINE_HOOK_LIMITS.teaserWindows);
  const impactCues = to.cues.entries.filter(c => c.kind === 'boundary').map(c => round3(c.seconds)).slice(0, ENGINE_HOOK_LIMITS.impactCues);
  return {version: ENGINE_HOOKS_VERSION, schedules: false, best, candidates: count, sections: {from: a, to: b},
    teaser: {intent: 'not-wired', sources, windows},
    sweeten: {exitSeconds: best?.exitSeconds ?? null, entrySeconds: best?.entrySeconds ?? null, impactCues}};
}

/** Read-only: the engine's best modelled candidate for a pair plus its section, teaser and sweetening data. */
export function engineOpportunities(input: EngineHookInput): EngineOpportunities {
  const {scored} = scorePair(input), top = scored[0];
  return opportunities(input.from.dossier, input.to.dossier, top ? hookOf(top.spec, input.sampleRate, top.model.score, 'modelled', null) : null,
    scored.length, input.earliestFrame / input.sampleRate);
}

/**
 * Read-only: the same data from an existing pair-search table (for example `SmallPlayer.pairPlanTable()`). The best is the
 * highest final among checked PASS/WARN candidates, else the best modelled one. The table is not changed.
 */
export function opportunitiesFromTable(table: PairPlanTable, from: SongDossier, to: SongDossier, sampleRate: number): EngineOpportunities {
  const all = table.slots.flatMap(slot => slot.ranked);
  const checked = all.filter(c => (c.status === 'checked-pass' || c.status === 'checked-warn') && c.final !== null)
    .sort((x, y) => y.final! - x.final! || x.spec.key.localeCompare(y.spec.key));
  const modelled = [...all].sort((x, y) => y.model.score - x.model.score || x.spec.key.localeCompare(y.spec.key));
  const pick = checked[0] ?? modelled[0];
  const best = pick ? hookOf(pick.spec, sampleRate, pick.model.score,
    pick.status === 'checked-pass' || pick.status === 'checked-warn' ? pick.status : 'modelled', pick.final) : null;
  const earliest = table.slots.length ? Math.min(...table.slots.map(s => s.exitFrame)) / sampleRate : 0;
  return opportunities(from, to, best, all.length, earliest);
}
