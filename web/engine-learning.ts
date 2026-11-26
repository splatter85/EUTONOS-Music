/**
 * Transition engine increment 6: learning (engine-learning@1, design 2.8 (f)).
 *
 * Moves preferences only inside the space the evaluator already allows:
 *  - Arms are coarse plan choices: family / entry style (the explore-menu@1 key), choreography, overlap bucket,
 *    entry kind and tempo strategy.
 *  - Context buckets are the tempo-gap band, A's exit section and B's entry section, and only when the plan record
 *    actually carries them. Key relation and energy direction are not recorded yet, so they are absent, never invented.
 *  - A hierarchical Beta model of "liked" per arm: arm-in-context shrinks towards the arm in its band, then the arm in
 *    every context, then its family (or its dimension's mean), then the global mean, then 0.5.
 *  - Ratings map to values through RATING_VALUE_MAP (`rating-map@1`; the owner has not decided the "ok" value yet).
 *  - Thompson sampling: one seeded posterior draw per arm, averaged over a candidate's arms, enters as a bounded term of
 *    at most LEARNING_POLICY.bound (20%) of the score range (pair search L0) or of each menu weight (explore menu).
 *  - The explore cap: at most one prior-ignoring explore draw in any four handovers by default.
 *  - Tags adjust parameters (too long / too short / too abrupt shift the overlap preference) or become labelled
 *    calibration examples for the evaluator. They are never arm values.
 *
 * Learning never schedules anything: it only re-weights candidates the planner built, and the player still pre-checks
 * every pick and excludes a failure. A cut is never on a learned menu. The snapshot (em.transition-prior.v1) is rebuilt
 * deterministically from the ratings: same ratings, same bytes. Deleting it returns the defaults. Pure data and maths:
 * no DOM and no Node APIs. Weights and shrinkage strengths are engineering starting points; nothing here was heard.
 */
import {EXPLORE_MENU_POLICY, type TransitionPlanRecord} from './transition-policy.js';
import {latestPerPlan, type TransitionFeedback} from './transition-feedback.js';
import {choreographyEntryStyle} from './layered-entry.js';
import {CONTEXT_KEYS, LEARNING_RECORD_POLICY, PRIOR_SNAPSHOT_VERSION, type LearningContext, type LearningRecord,
  type SelectionKind} from './learning-record.js';

export {PRIOR_SNAPSHOT_VERSION, LEARNING_RECORD_POLICY, type LearningRecord, type SelectionKind, type LearningContext};

/**
 * Rating values. Owner decision 5 (design section 11) is still open: "ok" may become neutral (0.5) instead of mildly
 * positive (0.4). Changing a value must bump the version so snapshots and plan records say which mapping they used.
 */
export const RATING_VALUE_MAP = Object.freeze({version: 'rating-map@1' as const,
  values: Object.freeze({love: 1, like: 0.75, ok: 0.4, dislike: 0} as const)});

export const LEARNING_POLICY = Object.freeze({
  version: LEARNING_RECORD_POLICY,
  /** Largest learned term, as a fraction of the score range (L0) or of a menu weight (explore menu). */
  bound: 0.2,
  /** L0: the score range never counts as narrower than this (equal finals still leave learning room). */
  minScoreRange: 0.1,
  /** Pseudo-ratings at 0.5 behind the global mean. */
  priorStrength: 2,
  /** Pseudo-ratings each level borrows from its parent level (larger = slower to move). */
  shrink: Object.freeze({parent: 4, arm: 4, band: 4, context: 4}),
  /** At most `max` explore draws in any `window` consecutive handovers (design: one in four, owner switch). */
  exploreCap: Object.freeze({window: 4, max: 1}),
  /** Share of the bound that the overlap-tag preference may use. */
  tagShare: 0.5,
  /** Pseudo-ratings behind the overlap-tag preference. */
  tagStrength: 4,
  /** Seeded posterior draws used to estimate a learned plan's chance of being picked. */
  chanceSamples: 256,
  /** Snapshot bounds (keeps the file small and the build deterministic). */
  maxContextsPerArm: 48,
  maxCalibration: 200,
  maxSnapshotBytes: 256 * 1024,
});
export const ARM_DIMENSIONS = ['family', 'choreo', 'overlap', 'entry', 'tempo'] as const;
export type ArmDimension = typeof ARM_DIMENSIONS[number];

/** Defect tags become labelled calibration examples for the evaluator; positive tags become positive examples. */
export const CALIBRATION_TAGS = Object.freeze({
  defect: ['volume-jump', 'bass-clash', 'clashing-beat', 'clashing-key', 'vocals-clash', 'tempo-change-audible', 'layered-entry-too-thin'] as const,
  positive: ['great-bass-handover', 'great-blend', 'great-layered-entry'] as const,
});

// ---------------------------------------------------------------------------------------------
// Arms and context
// ---------------------------------------------------------------------------------------------
/** What the learner needs to know about one plan or candidate. */
export interface ArmDescriptor {
  /** explore-menu@1 key: a policy recipe, a route-free recipe, or `fallback-layered-entry/<style>`. */
  readonly key: string;
  readonly choreography: string | null;
  readonly overlapBars: number | null;
  /** Band-wise entry style (bass-first, mid-first, high-first, drums-first); null = full-band entry. */
  readonly entryStyle: string | null;
  readonly tempoStrategy: string;
  readonly context: LearningContext;
}
const BEATMATCHED = ['blend', 'loudness-match', 'filter-sweep', 'loop-extend', 'meet-in-middle', 'dual-ramp'];
/** Same strategy names as engine-candidates@1 (`CandidateSpec.tempo.strategy`). */
export function tempoStrategyOf(recipe: string): string {
  if (['blend', 'loudness-match', 'filter-sweep', 'loop-extend'].includes(recipe)) return 'stretch-b';
  if (recipe === 'meet-in-middle') return 'meet';
  if (recipe === 'dual-ramp') return 'dual-ramp';
  if (recipe === 'tempo-ramp' || recipe === 'brake') return 'native-rate';
  return 'native';
}
export function overlapBucket(bars: number | null): string | null {
  if (bars === null || !Number.isFinite(bars) || bars < 0) return null;
  return bars === 0 ? 'none' : bars <= 2 ? 'short' : bars <= 8 ? 'medium' : 'long';
}
const LAYERED = 'fallback-layered-entry/';
const isCutKey = (key: string): boolean => key === 'cut' || key === 'fallback-cut';
const clean = (s: string): string => s.toLowerCase().replace(/[^a-z0-9./_-]/g, '-').slice(0, 64);
/** Arm keys of one plan (4 or 5: choreography only when the plan has one). */
export function armKeys(d: ArmDescriptor): string[] {
  const arms = [`family:${clean(d.key)}`];
  if (d.choreography) arms.push(`choreo:${clean(d.choreography)}`);
  const overlap = overlapBucket(d.overlapBars);
  if (overlap) arms.push(`overlap:${overlap}`);
  arms.push(`entry:${clean(d.entryStyle ?? (d.key.startsWith(LAYERED) ? d.key.slice(LAYERED.length) : 'full'))}`);
  arms.push(`tempo:${clean(d.tempoStrategy)}`);
  return arms;
}
/** Parent of an arm for shrinkage: a family arm shrinks to its recipe group, other arms to their dimension's mean. */
export function parentOf(arm: string): string {
  const [dim, value = ''] = arm.split(':', 2) as [string, string?];
  if (dim !== 'family') return `dim:${dim}`;
  if (value.startsWith(LAYERED)) return 'group:fallback-layered-entry';
  if (value.startsWith('fallback-')) return 'group:route-free';
  return BEATMATCHED.includes(value) ? 'group:beatmatched' : 'group:fx';
}
/** Only buckets with data: the band always exists on a plan record; sections only when the record has them. */
export function contextKeyOf(ctx: LearningContext): string | null {
  const parts = CONTEXT_KEYS.filter(k => ctx[k] !== undefined && ctx[k] !== null).map(k => `${k}=${clean(ctx[k]!)}`);
  return parts.length > (ctx.band !== undefined ? 1 : 0) ? parts.join('|') : null;
}
const SECTIONS = ['intro', 'build', 'drop', 'breakdown', 'outro'];
/** Context from data that exists: a tempo band and analysed section labels; anything missing stays absent. */
export function learningContext(band: string | null | undefined, exit: string | null | undefined, entry: string | null | undefined): LearningContext {
  return {...(band ? {band: clean(band)} : {}), ...(exit && SECTIONS.includes(exit) ? {exit} : {}), ...(entry && SECTIONS.includes(entry) ? {entry} : {})};
}
/** Arms of a recorded plan; null for a cut (never learned from: a cut is never an automatic candidate). */
export function descriptorOfRecord(plan: TransitionPlanRecord): ArmDescriptor | null {
  if (isCutKey(plan.recipe)) return null;
  const layered = plan.entryStyle?.source === 'layered-entry@1' ? `${LAYERED}${plan.entryStyle.style}` : null;
  const recorded = plan.learning?.context ?? {};
  return {key: layered ?? plan.recipe, choreography: plan.choreography?.name ?? null, overlapBars: plan.overlapBars,
    entryStyle: plan.entryStyle?.style ?? null, tempoStrategy: tempoStrategyOf(plan.recipe),
    context: {...recorded, band: plan.tempo.band}};
}

/** Minimal view of a planned set choice (src/mix-transition SetTransitionChoice), read defensively. */
export interface ChoiceLike {
  readonly kind: string;
  readonly plan: object;
  readonly policy?: {readonly band: string};
  readonly structure?: {readonly exit: {readonly label: string | null; readonly analysed: boolean};
    readonly entry: {readonly label: string | null; readonly analysed: boolean}};
}
/** Arms of a planned choice, mirroring how setTransitionRecord fills the plan record. `key` is the menu key. */
export function descriptorOfChoice(key: string, choice: ChoiceLike): ArmDescriptor {
  const plan = choice.plan as {recipe?: string; bars?: number; overlapBeats?: number; layered?: {style: string} | null;
    choreography?: {params?: {name: string; overlapBars: number}} | null};
  const choreo = choice.kind === 'analyzed' ? plan.choreography?.params ?? null : null;
  const overlapBars = choreo ? choreo.overlapBars : choice.kind === 'analyzed' ? (plan.overlapBeats ?? 0) / 4 : plan.bars || null;
  const recipe = plan.recipe ?? key;
  const st = choice.structure;
  return {key, choreography: choreo?.name ?? null, overlapBars, entryStyle: plan.layered?.style ?? choreographyEntryStyle(choreo?.name) ?? null,
    tempoStrategy: tempoStrategyOf(recipe),
    context: learningContext(choice.policy?.band ?? null, st?.exit.analysed ? st.exit.label : null, st?.entry.analysed ? st.entry.label : null)};
}
/** Minimal view of a pair-search candidate (engine-candidates@1 CandidateSpec). */
export interface CandidateLike {
  readonly spec: {readonly recipe: string; readonly overlapBars: number | null; readonly tempo: {readonly strategy: string};
    readonly exit: {readonly section: string | null}; readonly entry: {readonly section: string | null}};
}
/** Arms of a pair-search candidate; the choreography is chosen later by the planner, so it is absent here. */
export function descriptorOfCandidate(c: CandidateLike, band: string | null): ArmDescriptor {
  const r = c.spec.recipe, layered = r.startsWith(LAYERED);
  return {key: layered ? r : r.replace(/\/.*$/, ''), choreography: null, overlapBars: c.spec.overlapBars,
    entryStyle: layered ? r.slice(LAYERED.length) : null, tempoStrategy: c.spec.tempo.strategy,
    context: learningContext(band, c.spec.exit.section, c.spec.entry.section)};
}

// ---------------------------------------------------------------------------------------------
// Snapshot em.transition-prior.v1
// ---------------------------------------------------------------------------------------------
export interface Stat { readonly n: number; readonly s: number }
export interface ArmStats {
  readonly all: Stat;
  readonly band: Readonly<Record<string, Stat>>;
  readonly context: Readonly<Record<string, Stat>>;
}
export interface CalibrationExample {
  readonly planId: string; readonly tag: string; readonly label: 'defect' | 'positive';
  readonly family: string; readonly measured: string | null; readonly device: string;
}
export interface PriorSnapshot {
  readonly version: typeof PRIOR_SNAPSHOT_VERSION;
  readonly policy: typeof LEARNING_POLICY.version;
  readonly mapping: typeof RATING_VALUE_MAP.version;
  readonly values: Readonly<Record<string, number>>;
  /** Rated plans used, plans skipped (cuts), unrated handovers seen (exposure only) and the newest rating time. */
  readonly source: {readonly ratings: number; readonly skipped: number; readonly handovers: number; readonly lastAt: string | null;
    /** EMF-S23: decisive blind A/B choices used (present only when at least one was), and their weights version. */
    readonly ab?: number; readonly abWeights?: typeof AB_WEIGHTS.version};
  readonly global: Stat;
  readonly parents: Readonly<Record<string, Stat>>;
  readonly arms: Readonly<Record<string, ArmStats>>;
  /** Unrated handovers per arm (exposure; an unrated handover is not a liked one). */
  readonly exposure: Readonly<Record<string, number>>;
  /** Overlap preference from tags: counts of plans tagged too long, too short, too abrupt, over `rated` plans. */
  readonly tags: {readonly tooLong: number; readonly tooShort: number; readonly tooAbrupt: number; readonly rated: number};
  readonly calibration: readonly CalibrationExample[];
  /** `prior-` + FNV-1a of the canonical snapshot without this field. */
  readonly hash: string;
}
const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;
const r4 = (x: number): number => Math.round(x * 1e4) / 1e4;
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0);
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
/** Two independent FNV-1a passes (64 bits) so different snapshots practically never share a hash. */
const hashOf = (text: string): string => `prior-${fnv1a(text)}${fnv1a(`${text.length}:${text}`)}`;
const add = (m: Map<string, {n: number; s: number}>, key: string, v: number): void => {
  const x = m.get(key) ?? {n: 0, s: 0}; x.n += 1; x.s += v; m.set(key, x);
};
const frozenStats = (m: Map<string, {n: number; s: number}>, limit = Infinity): Record<string, Stat> => {
  // Deterministic cap: most-rated first, then key order.
  const kept = [...m.entries()].sort(([ka, a], [kb, b]) => b.n - a.n || (ka < kb ? -1 : ka > kb ? 1 : 0)).slice(0, limit);
  return Object.fromEntries(kept.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, x]) => [k, {n: x.n, s: r6(x.s)}]));
};

/**
 * EMF-S23: how one blind A/B choice enters the priors (`ab-weights@1`). A decisive choice is one pairwise preference: each
 * arm only the winner has gets one observation at `winner`, each arm only the loser has gets one at `loser`; arms both
 * candidates share are skipped (the choice says nothing about them). "No preference" adds nothing. A/B observations feed
 * the arm, band, context and parent statistics but never the global mean, the tags or the calibration examples, and the
 * learned term they move is still clamped by LEARNING_POLICY.bound (20%) with the same shrinkage and explore cap, so an
 * A/B choice can never weigh more than one rating of the same arm. Engineering starting values; nothing here was heard.
 */
export const AB_WEIGHTS = Object.freeze({version: 'ab-weights@1' as const, winner: 0.75, loser: 0.25});
/** Minimal view of a stored A/B choice (web/ab-protocol.ts em.ab-choice.v1), read structurally. */
export interface AbCandidateLike {
  readonly key: string; readonly recipe: string; readonly overlapBars: number | null; readonly tempo: string;
  readonly exitSection: string | null; readonly entrySection: string | null;
}
export interface AbChoiceLike {
  readonly id: string; readonly band: string | null; readonly winner: string | null;
  readonly candidates: readonly [AbCandidateLike, AbCandidateLike];
}
/** Arms of one A/B candidate (same mapping as a pair-search candidate). */
export function descriptorOfAbCandidate(c: AbCandidateLike, band: string | null): ArmDescriptor {
  return descriptorOfCandidate({spec: {recipe: c.recipe, overlapBars: c.overlapBars, tempo: {strategy: c.tempo},
    exit: {section: c.exitSection}, entry: {section: c.entrySection}}}, band);
}
export interface BuildInput {
  /** Ratings (em.transition-feedback.v1); the latest rating per plan counts. */
  readonly ratings: readonly TransitionFeedback[];
  /** Optional plan records of handovers (rated or not) for exposure counts only; never values. */
  readonly handovers?: readonly TransitionPlanRecord[];
  /** EMF-S23: optional blind A/B choices (one per id), weighted by AB_WEIGHTS. Absent or empty leaves the snapshot unchanged. */
  readonly abChoices?: readonly AbChoiceLike[];
}
/** Deterministic: the same ratings (in any order) give the same snapshot, byte for byte. */
export function buildPriorSnapshot(input: BuildInput): PriorSnapshot {
  const latest = latestPerPlan(input.ratings).sort((a, b) => a.planId < b.planId ? -1 : a.planId > b.planId ? 1 : 0);
  let gn = 0, gs = 0, ratings = 0, skipped = 0, lastAt: string | null = null;
  const parents = new Map<string, {n: number; s: number}>(), all = new Map<string, {n: number; s: number}>();
  const bands = new Map<string, Map<string, {n: number; s: number}>>(), contexts = new Map<string, Map<string, {n: number; s: number}>>();
  const tags = {tooLong: 0, tooShort: 0, tooAbrupt: 0, rated: 0};
  const calibration: CalibrationExample[] = [];
  const rated = new Set<string>();
  for (const entry of latest) {
    const d = descriptorOfRecord(entry.plan);
    if (!d) { skipped++; continue; }
    const v = RATING_VALUE_MAP.values[entry.rating];
    ratings++; rated.add(entry.planId); gn++; gs += v;
    if (lastAt === null || entry.at > lastAt) lastAt = entry.at;
    const ctxKey = contextKeyOf(d.context);
    for (const arm of armKeys(d)) {
      add(parents, parentOf(arm), v); add(all, arm, v);
      if (d.context.band) { const m = bands.get(arm) ?? new Map(); add(m, d.context.band, v); bands.set(arm, m); }
      if (ctxKey) { const m = contexts.get(arm) ?? new Map(); add(m, ctxKey, v); contexts.set(arm, m); }
    }
    tags.rated++;
    if (entry.tags.includes('too-long')) tags.tooLong++;
    if (entry.tags.includes('too-short')) tags.tooShort++;
    if (entry.tags.includes('too-abrupt')) tags.tooAbrupt++;
    for (const tag of entry.tags) {
      const label = (CALIBRATION_TAGS.defect as readonly string[]).includes(tag) ? 'defect' : (CALIBRATION_TAGS.positive as readonly string[]).includes(tag) ? 'positive' : null;
      if (label) calibration.push({planId: entry.planId, tag, label, family: d.key.slice(0, 64), measured: entry.measured?.status ?? null, device: entry.device});
    }
  }
  let ab = 0;
  const abSeen = new Set<string>();
  for (const choice of [...(input.abChoices ?? [])].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    if (abSeen.has(choice.id)) continue;
    abSeen.add(choice.id);
    const [first, second] = choice.candidates;
    if (choice.winner === null || first.key === second.key || (choice.winner !== first.key && choice.winner !== second.key)) continue;
    const [won, lost] = choice.winner === first.key ? [first, second] : [second, first];
    if (isCutKey(won.recipe) || isCutKey(lost.recipe)) continue;
    const dw = descriptorOfAbCandidate(won, choice.band), dl = descriptorOfAbCandidate(lost, choice.band);
    const wArms = armKeys(dw), lArms = armKeys(dl);
    const credit = (d: ArmDescriptor, arm: string, v: number): void => {
      add(parents, parentOf(arm), v); add(all, arm, v);
      if (d.context.band) { const m = bands.get(arm) ?? new Map(); add(m, d.context.band, v); bands.set(arm, m); }
      const ctxKey = contextKeyOf(d.context);
      if (ctxKey) { const m = contexts.get(arm) ?? new Map(); add(m, ctxKey, v); contexts.set(arm, m); }
    };
    let moved = false;
    for (const arm of wArms) if (!lArms.includes(arm)) { credit(dw, arm, AB_WEIGHTS.winner); moved = true; }
    for (const arm of lArms) if (!wArms.includes(arm)) { credit(dl, arm, AB_WEIGHTS.loser); moved = true; }
    if (moved) ab++;
  }
  const exposure = new Map<string, number>();
  let handovers = 0;
  const seen = new Set<string>();
  for (const plan of [...(input.handovers ?? [])].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    if (seen.has(plan.id) || rated.has(plan.id)) continue;
    seen.add(plan.id);
    const d = descriptorOfRecord(plan);
    if (!d) continue;
    handovers++;
    for (const arm of armKeys(d)) exposure.set(arm, (exposure.get(arm) ?? 0) + 1);
  }
  const arms: Record<string, ArmStats> = {};
  for (const arm of [...all.keys()].sort()) {
    arms[arm] = {all: frozenStats(new Map([[arm, all.get(arm)!]]))[arm]!, band: frozenStats(bands.get(arm) ?? new Map()),
      context: frozenStats(contexts.get(arm) ?? new Map(), LEARNING_POLICY.maxContextsPerArm)};
  }
  calibration.sort((a, b) => a.planId < b.planId ? -1 : a.planId > b.planId ? 1 : a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0);
  const body: Omit<PriorSnapshot, 'hash'> = {version: PRIOR_SNAPSHOT_VERSION, policy: LEARNING_POLICY.version, mapping: RATING_VALUE_MAP.version,
    values: {...RATING_VALUE_MAP.values}, source: {ratings, skipped, handovers, lastAt, ...(ab > 0 ? {ab, abWeights: AB_WEIGHTS.version} : {})}, global: {n: gn, s: r6(gs)},
    parents: frozenStats(parents), arms, exposure: Object.fromEntries([...exposure.entries()].sort(([a], [b]) => a < b ? -1 : 1)),
    tags, calibration: calibration.slice(0, LEARNING_POLICY.maxCalibration)};
  return {...body, hash: hashOf(canonical(body))};
}
export const defaultPriorSnapshot = (): PriorSnapshot => buildPriorSnapshot({ratings: []});
export const DEFAULT_PRIOR_HASH = defaultPriorSnapshot().hash;
/** The exact bytes stored on disk: canonical JSON (sorted keys) and a newline. */
export function serializePriorSnapshot(s: PriorSnapshot): string { return `${canonical(s)}\n`; }

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStat = (v: unknown): v is Stat => isRec(v) && Object.keys(v).length === 2 && Number.isSafeInteger(v.n) && (v.n as number) >= 0 &&
  typeof v.s === 'number' && Number.isFinite(v.s) && v.s >= 0 && v.s <= (v.n as number) + 1e-6;
const statMap = (v: unknown): boolean => isRec(v) && Object.entries(v).every(([k, x]) => k.length <= 200 && isStat(x));
/** Strict parse of a stored snapshot: wrong version, mapping, shape or hash throws (the caller falls back to defaults). */
export function parsePriorSnapshot(value: unknown): PriorSnapshot {
  const bad = (what: string): never => { throw new Error(`Invalid transition prior snapshot: ${what}`); };
  if (!isRec(value)) return bad('not an object');
  const keys = ['version', 'policy', 'mapping', 'values', 'source', 'global', 'parents', 'arms', 'exposure', 'tags', 'calibration', 'hash'];
  if (Object.keys(value).length !== keys.length || !keys.every(k => k in value)) return bad('fields');
  if (value.version !== PRIOR_SNAPSHOT_VERSION) return bad('version');
  if (value.policy !== LEARNING_POLICY.version) return bad('policy');
  if (value.mapping !== RATING_VALUE_MAP.version) return bad('mapping (rebuild the snapshot from the ratings)');
  if (canonical(value.values) !== canonical(RATING_VALUE_MAP.values)) return bad('values');
  const src = value.source;
  if (!isRec(src) || !Number.isSafeInteger(src.ratings) || !Number.isSafeInteger(src.skipped) || !Number.isSafeInteger(src.handovers) ||
    !(src.lastAt === null || typeof src.lastAt === 'string')) return bad('source');
  if ((src.ab === undefined) !== (src.abWeights === undefined) || (src.ab !== undefined && !(Number.isSafeInteger(src.ab) && (src.ab as number) > 0))
    || (src.abWeights !== undefined && src.abWeights !== AB_WEIGHTS.version)) return bad('source (A/B)');
  if (!isStat(value.global) || !statMap(value.parents)) return bad('stats');
  if (!isRec(value.arms) || !Object.values(value.arms).every(a => isRec(a) && isStat(a.all) && statMap(a.band) && statMap(a.context))) return bad('arms');
  if (!isRec(value.exposure) || !Object.values(value.exposure).every(x => Number.isSafeInteger(x))) return bad('exposure');
  const t = value.tags;
  if (!isRec(t) || !['tooLong', 'tooShort', 'tooAbrupt', 'rated'].every(k => Number.isSafeInteger(t[k]))) return bad('tags');
  if (!Array.isArray(value.calibration) || value.calibration.length > LEARNING_POLICY.maxCalibration) return bad('calibration');
  const {hash, ...body} = value;
  if (typeof hash !== 'string' || hash !== hashOf(canonical(body))) return bad('hash does not match its content');
  return value as unknown as PriorSnapshot;
}

// ---------------------------------------------------------------------------------------------
// Posterior and Thompson sampling
// ---------------------------------------------------------------------------------------------
export interface Posterior { readonly alpha: number; readonly beta: number; readonly mean: number; readonly n: number; readonly level: string }
const ZERO: Stat = {n: 0, s: 0};
/** Hierarchical Beta posterior for one arm in one context (see the file header for the shrinkage chain). */
export function armPosterior(s: PriorSnapshot, arm: string, ctx: LearningContext = {}): Posterior {
  const k = LEARNING_POLICY.shrink;
  const shrunk = (st: Stat, priorMean: number, strength: number): number => (st.s + strength * priorMean) / (st.n + strength);
  const mG = shrunk(s.global, 0.5, LEARNING_POLICY.priorStrength);
  const mP = shrunk(s.parents[parentOf(arm)] ?? ZERO, mG, k.parent);
  const stats = s.arms[arm];
  // Levels from coarse to fine; the posterior is the finest level, with its parent's mean as pseudo-ratings.
  const levels: {stat: Stat; strength: number; level: string}[] = [{stat: stats?.all ?? ZERO, strength: k.arm, level: 'arm'}];
  if (ctx.band) levels.push({stat: stats?.band[ctx.band] ?? ZERO, strength: k.band, level: 'band'});
  const ctxKey = contextKeyOf(ctx);
  if (ctxKey) levels.push({stat: stats?.context[ctxKey] ?? ZERO, strength: k.context, level: 'context'});
  let prior = mP;
  for (let i = 0; i < levels.length - 1; i++) prior = shrunk(levels[i]!.stat, prior, levels[i]!.strength);
  const last = levels[levels.length - 1]!;
  const alpha = last.stat.s + last.strength * prior, beta = last.stat.n - last.stat.s + last.strength * (1 - prior);
  return {alpha, beta, mean: alpha / (alpha + beta), n: last.stat.n, level: last.level};
}

/** Mulberry32, the same generator family as transition-policy's seededRandom. */
function rng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
function normal(random: () => number): number {
  const u = Math.max(1e-12, random()), v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
/** Marsaglia-Tsang gamma sampler (shape > 0, scale 1). */
function gamma(shape: number, random: () => number): number {
  if (shape < 1) return gamma(shape + 1, random) * Math.pow(Math.max(1e-12, random()), 1 / shape);
  const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (let i = 0; i < 64; i++) {
    let x: number, v: number;
    do { x = normal(random); v = 1 + c * x; } while (v <= 0);
    v = v * v * v;
    const u = random();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(Math.max(1e-300, u)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return shape;
}
export function sampleBeta(alpha: number, beta: number, random: () => number): number {
  const a = gamma(Math.max(1e-3, alpha), random), b = gamma(Math.max(1e-3, beta), random);
  return a + b > 0 ? a / (a + b) : 0.5;
}
/** Seed of one learned draw: depends on the explore seed, the draw number and a salt, never on wall time. */
export const learningSeed = (seed: number, attempt: number, salt = 0): number =>
  (Math.imul((seed >>> 0) ^ 0x2545f491, 0x01000193) + Math.imul(attempt + 1, 0x9e3779b1) + Math.imul(salt + 1, 0x85ebca6b)) >>> 0;

/** Overlap preference from tags, in (-1, 1): negative after "too long" ratings, positive after "too short"/"too abrupt". */
export function overlapPreference(s: PriorSnapshot): number {
  const t = s.tags;
  return (t.tooShort + t.tooAbrupt - t.tooLong) / (t.rated + LEARNING_POLICY.tagStrength);
}
/** Tag nudge for one plan, a fraction of the bound: shorter overlaps gain after "too long", longer ones after "too short". */
export function tagNudge(s: PriorSnapshot, d: ArmDescriptor): number {
  const bucket = overlapBucket(d.overlapBars), pref = overlapPreference(s), size = LEARNING_POLICY.bound * LEARNING_POLICY.tagShare;
  return bucket === 'long' ? pref * size : bucket === 'short' || bucket === 'none' ? -pref * size : 0;
}
const clampBound = (x: number): number => Math.max(-LEARNING_POLICY.bound, Math.min(LEARNING_POLICY.bound, x));
/**
 * One Thompson draw of the learned term for each candidate, in [-bound, +bound]: each arm's posterior is sampled once per
 * draw (shared by candidates with that arm), a candidate's sample is the mean over its arms, mapped to bound x (2θ - 1),
 * plus the tag nudge, clamped to the bound.
 */
export function thompsonTerms(s: PriorSnapshot, candidates: readonly ArmDescriptor[], random: () => number): number[] {
  const draws = new Map<string, number>();
  const sample = (arm: string, ctx: LearningContext): number => {
    const key = `${arm}#${contextKeyOf(ctx) ?? ctx.band ?? ''}`;
    let v = draws.get(key);
    if (v === undefined) { const p = armPosterior(s, arm, ctx); v = sampleBeta(p.alpha, p.beta, random); draws.set(key, v); }
    return v;
  };
  return candidates.map(d => {
    const arms = armKeys(d), theta = arms.reduce((sum, arm) => sum + sample(arm, d.context), 0) / arms.length;
    return clampBound(LEARNING_POLICY.bound * (2 * theta - 1) + tagNudge(s, d));
  });
}
/** Posterior-mean term (no sampling), for readouts and the report. */
export function meanTerm(s: PriorSnapshot, d: ArmDescriptor): number {
  const arms = armKeys(d), theta = arms.reduce((sum, arm) => sum + armPosterior(s, arm, d.context).mean, 0) / arms.length;
  return clampBound(LEARNING_POLICY.bound * (2 * theta - 1) + tagNudge(s, d));
}

// ---------------------------------------------------------------------------------------------
// Explore menu (explore-menu@1) with the learned term
// ---------------------------------------------------------------------------------------------
/** The explore menu's floor rule (every candidate keeps EXPLORE_MENU_POLICY.floorShare of an even share). */
export function floorWeights(raw: readonly number[]): number[] {
  const w = raw.map(x => Math.max(0, x)), total = w.reduce((a, b) => a + b, 0) || w.length;
  const floor = EXPLORE_MENU_POLICY.floorShare * total / w.length;
  return w.map(x => Math.round(Math.max(floor, x) * 1e6) / 1e6);
}
export interface LearnedMenu {
  /** Weights handed to `exploreMenuDraw` (base weight x (1 + term), before its floor). */
  readonly weights: readonly number[];
  readonly terms: readonly number[];
  /** Estimated chance of each candidate being drawn (seeded posterior samples, floor applied). */
  readonly chances: readonly number[];
}
/**
 * Learned weights for one explore-menu draw. Each weight moves by at most the bound (x0.8 .. x1.2) before the menu's
 * floor, so the menu's variety stays and no style is starved. A cut is refused: it is never on a menu.
 */
export function learnedMenuWeights(s: PriorSnapshot, candidates: readonly ArmDescriptor[], base: readonly number[], seed: number, attempt: number): LearnedMenu {
  if (candidates.some(c => isCutKey(c.key))) throw new Error('A cut is never on a learned menu.');
  if (candidates.length !== base.length) throw new Error('Menu weights and candidates differ in length.');
  const terms = thompsonTerms(s, candidates, rng(learningSeed(seed, attempt)));
  const weights = base.map((w, i) => r6(Math.max(0, w) * (1 + terms[i]!)));
  const chances = new Array<number>(candidates.length).fill(0);
  for (let k = 0; k < LEARNING_POLICY.chanceSamples; k++) {
    const t = thompsonTerms(s, candidates, rng(learningSeed(seed, attempt, k + 1)));
    const w = floorWeights(base.map((b, i) => Math.max(0, b) * (1 + t[i]!))), sum = w.reduce((a, b) => a + b, 0);
    w.forEach((x, i) => { chances[i]! += x / sum / LEARNING_POLICY.chanceSamples; });
  }
  return {weights, terms: terms.map(r4), chances: chances.map(r4)};
}
/** Exact chance of index `i` in a plain explore-menu draw with these (already floored) weights. */
export function drawChance(weights: readonly number[], i: number): number {
  const sum = weights.reduce((a, b) => a + b, 0);
  return sum > 0 ? r4((weights[i] ?? 0) / sum) : 0;
}

// ---------------------------------------------------------------------------------------------
// Pair search L0 with the learned term
// ---------------------------------------------------------------------------------------------
/** Score range the learned term is a fraction of: the spread of the checked finals, at least minScoreRange. */
export function scoreRange(finals: readonly number[]): number {
  if (!finals.length) return LEARNING_POLICY.minScoreRange;
  return Math.max(LEARNING_POLICY.minScoreRange, Math.max(...finals) - Math.min(...finals));
}
export interface LearnedRanking {
  /** Absolute score adjustments (term x range), one per candidate. */
  readonly adjustments: readonly number[];
  readonly terms: readonly number[];
  /** Estimated chance of each candidate ranking first (seeded posterior samples). */
  readonly chances: readonly number[];
}
/** Learned term for checked plans: analysis and evaluation still dominate (the term is at most 20% of the score range). */
export function learnedRanking(s: PriorSnapshot, candidates: readonly ArmDescriptor[], finals: readonly number[], seed: number): LearnedRanking {
  if (candidates.length !== finals.length) throw new Error('Finals and candidates differ in length.');
  const range = scoreRange(finals);
  const terms = thompsonTerms(s, candidates, rng(learningSeed(seed, 0, 7919)));
  const wins = new Array<number>(candidates.length).fill(0);
  for (let k = 0; k < LEARNING_POLICY.chanceSamples; k++) {
    const t = thompsonTerms(s, candidates, rng(learningSeed(seed, 0, 7919 + k + 1)));
    let best = 0;
    for (let i = 1; i < finals.length; i++) if (finals[i]! + t[i]! * range > finals[best]! + t[best]! * range) best = i;
    if (finals.length) wins[best]! += 1 / LEARNING_POLICY.chanceSamples;
  }
  return {adjustments: terms.map(t => r6(t * range)), terms: terms.map(r4), chances: wins.map(r4)};
}

// ---------------------------------------------------------------------------------------------
// Explore cap
// ---------------------------------------------------------------------------------------------
/**
 * Selection for the next handover. Explore off: deterministic Auto. Learning off: today's behaviour (every handover is a
 * prior-ignoring explore draw). Learning on: an explore draw only when the last window-1 handovers leave room under the
 * cap; otherwise a learned draw. `history` holds the selections actually recorded (a fallback to Auto counts as Auto).
 */
export function selectionFor(history: readonly SelectionKind[], learning: boolean, explore: boolean,
  cap: {readonly window: number; readonly max: number} = LEARNING_POLICY.exploreCap): SelectionKind {
  if (!explore) return 'auto';
  if (!learning) return 'explore';
  const recent = history.slice(-(cap.window - 1)).filter(k => k === 'explore').length;
  return recent + 1 <= cap.max ? 'explore' : 'learned';
}

// ---------------------------------------------------------------------------------------------
// Plan record field and report summary
// ---------------------------------------------------------------------------------------------
export function learningRecord(input: {readonly selection: SelectionKind; readonly seed: number | null; readonly chance: number;
  readonly snapshot: PriorSnapshot; readonly descriptor: ArmDescriptor | null; readonly term?: number}): LearningRecord {
  const d = input.descriptor;
  return {policy: LEARNING_RECORD_POLICY, selection: input.selection, seed: input.seed, chance: r4(Math.max(0, Math.min(1, input.chance))),
    prior: {version: PRIOR_SNAPSHOT_VERSION, hash: input.snapshot.hash, ratings: input.snapshot.source.ratings},
    mapping: input.snapshot.mapping, cap: {...LEARNING_POLICY.exploreCap}, arms: d ? armKeys(d) : [], context: d ? {...d.context} : {},
    ...(input.term !== undefined ? {term: r4(input.term)} : {})};
}
export interface ArmSummary {
  readonly arm: string; readonly ratings: number; readonly rawMean: number | null;
  readonly priorMean: number; readonly posteriorMean: number; readonly unrated: number; readonly small: boolean;
}
/**
 * Per-arm prior (what the arm would be with no own ratings: its parent's shrunk mean) and posterior (with its ratings,
 * all contexts). `small` marks arms under `minGroup` ratings: the report prints them as too small to read.
 */
export function armSummaries(s: PriorSnapshot, minGroup = 5): ArmSummary[] {
  const empty: PriorSnapshot = {...s, arms: {}};
  return Object.keys(s.arms).sort().map(arm => {
    const st = s.arms[arm]!.all;
    return {arm, ratings: st.n, rawMean: st.n ? r4(st.s / st.n) : null, priorMean: r4(armPosterior(empty, arm).mean),
      posteriorMean: r4(armPosterior(s, arm).mean), unrated: s.exposure[arm] ?? 0, small: st.n < minGroup};
  });
}
