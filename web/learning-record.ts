/**
 * Transition engine increment 6 (learning): the optional `learning` field of a transition plan record
 * (`em.transition-plan.v1`). Pure data with no imports, so the plan validator in transition-policy.ts and the
 * learner in engine-learning.ts can both use it without an import cycle.
 *
 * It says how this plan was selected (deterministic Auto, a seeded explore draw that ignores the priors, or a
 * learned draw that used the priors as a bounded term), the seed, the chance this plan had of being picked, and
 * which prior snapshot was in force. Optional and compatible like `entryStyle`: records without it keep their ids.
 */
export const LEARNING_RECORD_POLICY = 'engine-learning@1' as const;
export const PRIOR_SNAPSHOT_VERSION = 'em.transition-prior.v1' as const;
export const SELECTION_KINDS = ['auto', 'explore', 'learned'] as const;
export type SelectionKind = typeof SELECTION_KINDS[number];
/** Context buckets. Only buckets with real data are ever present; missing context is never invented. */
export const CONTEXT_KEYS = ['band', 'exit', 'entry', 'key', 'energy'] as const;
export type LearningContextKey = typeof CONTEXT_KEYS[number];
export type LearningContext = Partial<Readonly<Record<LearningContextKey, string>>>;

export interface LearningRecord {
  readonly policy: typeof LEARNING_RECORD_POLICY;
  readonly selection: SelectionKind;
  /** Seed of the draw (explore seed for this handover); null for deterministic Auto. */
  readonly seed: number | null;
  /** Probability this plan had of being picked at its draw (0..1, 4 decimals); 1 for deterministic Auto. */
  readonly chance: number;
  /** Prior snapshot in force: version, content hash and the number of rated plans behind it. */
  readonly prior: {readonly version: typeof PRIOR_SNAPSHOT_VERSION; readonly hash: string; readonly ratings: number};
  /** Rating-to-value mapping version used by that snapshot. */
  readonly mapping: string;
  /** Explore cap in force: at most `max` explore draws in any `window` consecutive handovers. */
  readonly cap: {readonly window: number; readonly max: number};
  /** The chosen plan's arms (`family:...`, `choreo:...`, `overlap:...`, `entry:...`, `tempo:...`). */
  readonly arms: readonly string[];
  /** The chosen plan's context buckets (only those with data). */
  readonly context: LearningContext;
  /** Bounded learned term applied to the chosen plan (fraction of the score range, within the policy bound). */
  readonly term?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const LABEL = /^[a-z0-9][a-z0-9./:@_-]{0,79}$/;
const KEYS = ['policy', 'selection', 'seed', 'chance', 'prior', 'mapping', 'cap', 'arms', 'context', 'term'];

/** Strict shape check for the optional plan-record field (unknown keys refused). */
export function isLearningRecord(value: unknown): value is LearningRecord {
  if (!isRecord(value) || Object.keys(value).some(k => !KEYS.includes(k))) return false;
  const r = value;
  if (r.policy !== LEARNING_RECORD_POLICY || !(SELECTION_KINDS as readonly unknown[]).includes(r.selection)) return false;
  if (!(r.seed === null || Number.isSafeInteger(r.seed) && (r.seed as number) >= 0)) return false;
  if (typeof r.chance !== 'number' || !Number.isFinite(r.chance) || r.chance < 0 || r.chance > 1) return false;
  const p = r.prior;
  if (!isRecord(p) || Object.keys(p).length !== 3 || p.version !== PRIOR_SNAPSHOT_VERSION || typeof p.hash !== 'string' || !LABEL.test(p.hash) ||
    !Number.isSafeInteger(p.ratings) || (p.ratings as number) < 0) return false;
  if (typeof r.mapping !== 'string' || !LABEL.test(r.mapping)) return false;
  const c = r.cap;
  if (!isRecord(c) || Object.keys(c).length !== 2 || !Number.isSafeInteger(c.window) || !Number.isSafeInteger(c.max) ||
    (c.window as number) < 1 || (c.max as number) < 0 || (c.max as number) > (c.window as number)) return false;
  if (!Array.isArray(r.arms) || r.arms.length > 8 || !r.arms.every(a => typeof a === 'string' && LABEL.test(a))) return false;
  if (!isRecord(r.context) || Object.entries(r.context).some(([k, v]) => !(CONTEXT_KEYS as readonly string[]).includes(k) || typeof v !== 'string' || !LABEL.test(v))) return false;
  if (r.term !== undefined && (typeof r.term !== 'number' || !Number.isFinite(r.term) || Math.abs(r.term) > 1)) return false;
  return true;
}
