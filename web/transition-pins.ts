/**
 * EMF-S23 transition editor: pinned handovers (`em.transition-pins.v1`, policy `transition-pins@1`).
 *
 * The owner picks one of the engine's ranked candidates for a song pair in the audition panel and pins it. The live DJ
 * then plans exactly that candidate for that pair (the planner's existing exact-candidate input), still pre-checked by
 * the evaluator; a refused or failing pin falls back to the normal ladder with a visible note. Nothing here plays,
 * schedules or plans audio. Pure data (no DOM, no Node APIs): the PC file, the relay, the browser store, the player and
 * tests share it.
 *
 * Pins are keyed by the two songs' audio SHA-256 (`<from>:<to>`, direction matters). Each pin carries its own
 * `updatedAt`; when two copies of a pair differ, the one with the newest `updatedAt` replaces the other whole (a tie keeps
 * the existing copy), so an older pending edit can never overwrite a newer record. Unpinning writes a newer record with
 * `active: false` (a tombstone), so the removal survives a merge. Unknown keys are refused everywhere. No free text.
 */
export const TRANSITION_PINS_ENVELOPE = 'em.transition-pins.v1' as const;
export const TRANSITION_PINS_POLICY = 'transition-pins@1' as const;
export const PIN_LIMITS = Object.freeze({
  /** Pairs (active pins plus tombstones) the store holds. */
  pairs: 256,
  /** The PC file and the browser cache never exceed this many serialized bytes of pins. */
  maxBytes: 160 * 1024,
  maxRev: 1_000_000_000,
  /** Largest exit bar (1-based bars are not used here: this is the generator's 0-based bar). */
  maxBar: 100_000,
  /** Largest B entry frame (unsigned 32-bit). */
  maxFrame: 4_294_967_295,
  maxBars: 64,
  keyChars: 160,
});

/** The exact-candidate planner input (`SetCandidateInput` in src/mix-transition.ts), without replay fields. */
export interface PinnedCandidate {
  /** Policy recipe, route-free recipe, bridge key or `fallback-layered-entry/<style>` (never a cut). */
  readonly recipe: string;
  /** 0-based A bar of the exit (the generator's bar). */
  readonly exitBar: number;
  /** Native B entry frame at `sampleRate`, or null when the planner picks B's entry. */
  readonly entryFrame: number | null;
  /** Overlap in A bars, or null when the planner chooses it. */
  readonly bars: number | null;
  readonly lastRung: boolean;
}
export interface TransitionPin {
  readonly candidate: PinnedCandidate;
  /** The generator's readable candidate key (engine-candidates@1). */
  readonly key: string;
  /** Sample rate the entry frame was measured at (the audition context's rate). */
  readonly sampleRate: number;
  /** False = unpinned (a tombstone that wins a merge only when newer). */
  readonly active: boolean;
  readonly updatedAt: string;
}
export type TransitionPins = Readonly<Record<string, TransitionPin>>;
export interface TransitionPinsDoc {
  readonly version: typeof TRANSITION_PINS_ENVELOPE;
  /** ISO time of the last accepted write; `null` when nothing was ever saved. */
  readonly updatedAt: string | null;
  readonly rev: number;
  readonly pins: TransitionPins;
}

const SHA256 = /^[0-9a-f]{64}$/;
const PAIR = /^([0-9a-f]{64}):([0-9a-f]{64})$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const RECIPE = /^[a-z][a-z0-9-]{0,47}(?:\/[a-z][a-z0-9-]{0,31})?$/;
const KEY = /^[a-z0-9|/._-]{1,160}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function exact(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`${label} has an unknown field`);
  for (const key of keys) if (!Object.hasOwn(value, key)) throw new Error(`${label}.${key} is missing`);
  return value;
}
const isoTime = (v: unknown, label: string): string => {
  if (typeof v !== 'string' || !ISO_TIME.test(v) || Number.isNaN(Date.parse(v))) throw new Error(`${label} must be an ISO time`);
  return v;
};
const intIn = (v: unknown, lo: number, hi: number, label: string): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < lo || v > hi) throw new Error(`${label} must be an integer from ${lo} to ${hi}`);
  return v;
};
const isCut = (recipe: string): boolean => recipe === 'cut' || recipe === 'fallback-cut';
export const timeOf = (iso: string | null | undefined): number => iso === null || iso === undefined ? -Infinity : Date.parse(iso);

/** Pair key: the two songs' audio SHA-256, outgoing first. */
export function pinPairKey(fromSha256: string, toSha256: string): string {
  if (!SHA256.test(fromSha256) || !SHA256.test(toSha256)) throw new Error('A pin needs both songs\' audio SHA-256 (64 lowercase hex).');
  if (fromSha256 === toSha256) throw new Error('A pin needs two different songs.');
  return `${fromSha256}:${toSha256}`;
}
export const isPinPairKey = (key: unknown): key is string => typeof key === 'string' && PAIR.test(key) && key.slice(0, 64) !== key.slice(65);

export function parsePinnedCandidate(value: unknown, label = 'candidate'): PinnedCandidate {
  const o = exact(value, ['recipe', 'exitBar', 'entryFrame', 'bars', 'lastRung'], label);
  if (typeof o.recipe !== 'string' || !RECIPE.test(o.recipe)) throw new Error(`${label}.recipe is not a recipe key`);
  if (isCut(o.recipe)) throw new Error(`${label}.recipe: a cut is never pinned (it is never an automatic candidate)`);
  if (typeof o.lastRung !== 'boolean') throw new Error(`${label}.lastRung must be true or false`);
  return {recipe: o.recipe, exitBar: intIn(o.exitBar, 0, PIN_LIMITS.maxBar, `${label}.exitBar`),
    entryFrame: o.entryFrame === null ? null : intIn(o.entryFrame, 0, PIN_LIMITS.maxFrame, `${label}.entryFrame`),
    bars: o.bars === null ? null : intIn(o.bars, 0, PIN_LIMITS.maxBars, `${label}.bars`), lastRung: o.lastRung};
}
export function parseTransitionPin(value: unknown, label = 'pin'): TransitionPin {
  const o = exact(value, ['candidate', 'key', 'sampleRate', 'active', 'updatedAt'], label);
  if (typeof o.key !== 'string' || !KEY.test(o.key)) throw new Error(`${label}.key is not a candidate key`);
  if (typeof o.active !== 'boolean') throw new Error(`${label}.active must be true or false`);
  return {candidate: parsePinnedCandidate(o.candidate, `${label}.candidate`), key: o.key,
    sampleRate: intIn(o.sampleRate, 8000, 384000, `${label}.sampleRate`), active: o.active, updatedAt: isoTime(o.updatedAt, `${label}.updatedAt`)};
}
export function parseTransitionPins(value: unknown): TransitionPins {
  if (!isRecord(value)) throw new Error('pins must be an object');
  const keys = Object.keys(value);
  if (keys.length > PIN_LIMITS.pairs) throw new Error(`at most ${PIN_LIMITS.pairs} pinned pairs (too large)`);
  const out: Record<string, TransitionPin> = {};
  for (const key of keys) {
    if (!isPinPairKey(key)) throw new Error('pin keys must be two different audio SHA-256 values joined by ":"');
    out[key] = parseTransitionPin(value[key]);
  }
  return out;
}
const sizeOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;
function checkSize(pins: TransitionPins): void {
  if (sizeOf(pins) > PIN_LIMITS.maxBytes) throw new Error('pins are too large');
}
export const isTooLargeMessage = (message: string): boolean => /too large/.test(message);
/** Strict check of a stored or returned doc. */
export function parseTransitionPinsDoc(value: unknown): TransitionPinsDoc {
  const o = exact(value, ['version', 'updatedAt', 'rev', 'pins'], 'transition pins');
  if (o.version !== TRANSITION_PINS_ENVELOPE) throw new Error('transition pins envelope');
  const updatedAt = o.updatedAt === null ? null : isoTime(o.updatedAt, 'updatedAt');
  const pins = parseTransitionPins(o.pins);
  checkSize(pins);
  return {version: TRANSITION_PINS_ENVELOPE, updatedAt, rev: intIn(o.rev, 0, PIN_LIMITS.maxRev, 'rev'), pins};
}
/** A write body: `{pins}` (optionally with the version); refuses every other key. */
export function parseTransitionPinsPatch(value: unknown): TransitionPins {
  if (!isRecord(value)) throw new Error('transition pins write must be an object');
  for (const key of Object.keys(value)) if (key !== 'version' && key !== 'pins') throw new Error('transition pins write has an unknown field');
  if (Object.hasOwn(value, 'version') && value.version !== TRANSITION_PINS_ENVELOPE) throw new Error('transition pins envelope');
  const pins = parseTransitionPins(value.pins);
  checkSize(pins);
  return pins;
}
export const emptyTransitionPinsDoc = (): TransitionPinsDoc => ({version: TRANSITION_PINS_ENVELOPE, updatedAt: null, rev: 0, pins: {}});

/**
 * Per-pair merge: each pin in `incoming` replaces the one in `base` only when its `updatedAt` is strictly newer (or the
 * pair is new). Returns the merged pins plus the keys taken from `incoming`. Throws when the pair or size cap would be
 * exceeded (nothing is half-applied).
 */
export function mergeTransitionPins(base: TransitionPins, incoming: TransitionPins): {pins: TransitionPins; taken: string[]} {
  const pins: Record<string, TransitionPin> = {...base};
  const taken: string[] = [];
  for (const [key, pin] of Object.entries(incoming)) {
    const have = Object.hasOwn(pins, key) ? pins[key] : undefined;
    if (have && timeOf(pin.updatedAt) <= timeOf(have.updatedAt)) continue;
    pins[key] = pin; taken.push(key);
  }
  if (Object.keys(pins).length > PIN_LIMITS.pairs) throw new Error(`at most ${PIN_LIMITS.pairs} pinned pairs (too large)`);
  checkSize(pins);
  return {pins, taken};
}

/** A strictly later time than `previous` (so two edits in one millisecond still order). */
export function nextStamp(now: Date, previous: string | null | undefined): string {
  const t = Math.max(now.getTime(), previous ? Date.parse(previous) + 1 : -Infinity);
  return new Date(t).toISOString();
}
/** Minimal view of an engine candidate (engine-candidates@1 `CandidateSpec`). */
export interface CandidateSpecLike {
  readonly key: string; readonly recipe: string; readonly kind: string; readonly lastRung: boolean; readonly overlapBars: number | null;
  readonly exit: {readonly bar: number}; readonly entry: {readonly frame: number | null};
}
/** A new active pin for one engine candidate, stamped strictly after any previous copy of the pair. */
export function pinFromCandidate(spec: CandidateSpecLike, sampleRate: number, now: Date, previous?: TransitionPin): TransitionPin {
  if (spec.kind === 'cut') throw new Error('A cut is never pinned.');
  return parseTransitionPin({candidate: {recipe: spec.recipe, exitBar: spec.exit.bar, entryFrame: spec.entry.frame, bars: spec.overlapBars, lastRung: spec.lastRung},
    key: spec.key, sampleRate, active: true, updatedAt: nextStamp(now, previous?.updatedAt)});
}
/** The tombstone that unpins a pair (keeps the last candidate for the record, `active: false`). */
export function unpinned(pin: TransitionPin, now: Date): TransitionPin {
  return {...pin, active: false, updatedAt: nextStamp(now, pin.updatedAt)};
}
/** The active pin for a pair, or null (no pin, a tombstone, or a malformed key). */
export function activePin(pins: TransitionPins, fromSha256: string, toSha256: string): TransitionPin | null {
  if (!SHA256.test(fromSha256) || !SHA256.test(toSha256) || fromSha256 === toSha256) return null;
  const key = `${fromSha256}:${toSha256}`;
  const pin = Object.hasOwn(pins, key) ? pins[key]! : null;
  return pin && pin.active ? pin : null;
}
/** Lookup the player takes (`SmallPlayer.setTransitionPins`). */
export type PinLookup = (fromSha256: string, toSha256: string) => TransitionPin | null;
