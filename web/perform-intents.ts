/**
 * S22 increment 4: typed engine intents the DJ may request. EMF-S24 (web/autonomous-performer.ts) is the only automatic
 * caller, and only when its booth setting is on; nothing in this module schedules anything.
 *
 * Pure and Node-testable. An intent is a musical wish ("sweeten the outro with an echo", "riser into the drop"), never a raw
 * rack call. `IntentGate` decides each request against a policy (master off switch, per-kind switches, caps and rate limits),
 * Hold (which suppresses every intent), manual ownership (a slot `you` lease always wins) and the grid source (intents need a
 * MEASURED grid; a requested pack grid is refused). An allowed intent becomes one rack action that the caller executes as the
 * DJ owner through `SmallPlayer.engineEffect()`; a prepared intent can be withdrawn before it is heard through
 * `SmallPlayer.cancelEngineEffect()`. EMF-S24 wires the teaser: an allowed teaser becomes one `TeaserAction` executed through
 * `SmallPlayer.engineTeaser()` and withdrawn through `SmallPlayer.cancelEngineTeaser()`.
 *
 * Every decision is journaled with the inputs it used (`em.perform-intents.v1`), so a record can be replayed exactly: the only
 * randomness is a seeded choice of unspecified parameters, drawn from the gate's seed and the request's sequence number.
 * There are no timers, no clocks read here and no scheduling: frames come from the caller's audio clock.
 */
import type {RackPerformAction} from '../src/control.js';
import type {RackOwner, RackSlot} from './fx-rack.js';
import type {TransportGridSource} from './transport-map.js';

export const INTENT_RECORD_VERSION = 'em.perform-intents.v1' as const;
export const INTENT_KINDS = ['sweeten-echo', 'sweeten-reverb', 'riser-into-drop', 'impact-on-downbeat', 'teaser-cue'] as const;
export type IntentKind = typeof INTENT_KINDS[number];
export type IntentSide = 'a' | 'b';

/** What the DJ may ask for. Optional fields left out are chosen conservatively (seeded where there is a choice). */
export type EngineIntent =
  | {readonly kind: 'sweeten-echo'; readonly side: IntentSide; readonly beats?: 1 | 2; readonly delay?: 0.5 | 0.75}
  | {readonly kind: 'sweeten-reverb'; readonly side: IntentSide; readonly beats?: 1 | 2}
  | {readonly kind: 'riser-into-drop'; readonly side: IntentSide; readonly bars?: 2 | 4}
  | {readonly kind: 'impact-on-downbeat'; readonly side: IntentSide}
  /**
   * EMF-S24: a short quantized preview of the incoming song on the playing deck `side`, returning to the shadow position.
   * `slot` is kept for shape compatibility (the S24 performer sets it to the teaser source index 0-2). Without `assetId` and
   * `startSeconds` (the incoming song and the section to quote) a teaser stays refused as `not-wired`.
   */
  | {readonly kind: 'teaser-cue'; readonly side: IntentSide; readonly slot: number; readonly beats?: 2 | 4;
    readonly assetId?: string; readonly startSeconds?: number; readonly gainDb?: number};

/** The rack action an allowed intent becomes (never FX off/on, never a playhead move). */
export type IntentAction = Exclude<RackPerformAction, {kind: 'fx-off' | 'fx-on'}>;
/** EMF-S24: what an allowed teaser becomes (executed by `SmallPlayer.engineTeaser`). */
export interface TeaserAction {
  readonly kind: 'teaser'; readonly side: IntentSide; readonly slot: number; readonly beats: 2 | 4;
  readonly assetId: string; readonly startSeconds: number; readonly gainDb: number;
}
/** Teaser bounds: at most 4 beats, never boosted above the incoming song's level, at most 12 dB down. Default 2 beats, -6 dB. */
export const TEASER_LIMITS = Object.freeze({maxBeats: 4, defaultBeats: 2 as const, minGainDb: -12, maxGainDb: 0, defaultGainDb: -6});

/** The rack slot each intent kind needs (null: no rack slot). */
export const INTENT_SLOTS: Readonly<Record<IntentKind, RackSlot | null>> = Object.freeze({
  'sweeten-echo': 'echo', 'sweeten-reverb': 'reverb', 'riser-into-drop': 'riser', 'impact-on-downbeat': 'impact', 'teaser-cue': null,
});

export interface IntentPolicy {
  /** Master switch. OFF by default: nothing is requested unless a caller turns it on. */
  readonly enabled: boolean;
  /** Per-kind switches. */
  readonly kinds: Readonly<Record<IntentKind, boolean>>;
  /** Minimum audio-clock gap between any two prepared intents, in seconds. */
  readonly minGapSeconds: number;
  /** Rolling window for the per-kind count, in seconds. */
  readonly windowSeconds: number;
  /** Most prepared intents of each kind inside one window. */
  readonly perKindMax: Readonly<Record<IntentKind, number>>;
  /** Most prepared intents in one gate's life (a set). */
  readonly sessionMax: number;
}

/** Hard bounds no policy may exceed: a looser policy is refused at construction, not clamped. */
export const INTENT_CAPS = Object.freeze({
  minGapSecondsFloor: 4,
  windowSecondsFloor: 30,
  windowSecondsCeiling: 600,
  perKindMaxCeiling: 4,
  sessionMaxCeiling: 64,
  journalMax: 512,
});

/** Conservative defaults: master switch off, teaser off, one gesture per 8 s, at most two of a kind per minute. */
export const DEFAULT_INTENT_POLICY: IntentPolicy = Object.freeze({
  enabled: false,
  kinds: Object.freeze({'sweeten-echo': true, 'sweeten-reverb': true, 'riser-into-drop': true, 'impact-on-downbeat': true, 'teaser-cue': false}),
  minGapSeconds: 8,
  windowSeconds: 60,
  perKindMax: Object.freeze({'sweeten-echo': 2, 'sweeten-reverb': 2, 'riser-into-drop': 1, 'impact-on-downbeat': 2, 'teaser-cue': 0}),
  sessionMax: 24,
});

export type IntentRefusal = 'invalid' | 'held' | 'disabled' | 'kind-disabled' | 'not-wired' | 'fx-off' | 'no-measured-grid'
  | 'manual-owned' | 'over-cap' | 'rate-cap' | 'busy' | 'rack' | 'too-late';

/** What the caller's audio side looks like at the moment of the request (all read-only snapshots). */
export interface IntentContext {
  /** Audio-clock frame now (graph clock), and its sample rate. */
  readonly frame: number;
  readonly sampleRate: number;
  /** The listener's Hold. Hold suppresses every intent. */
  readonly hold: boolean;
  /** The rack's FX off. */
  readonly fxOff: boolean;
  /** Rack slot owners now (S20 lane semantics: `you` while a manual effect leases the slot). */
  readonly owners: Readonly<Record<RackSlot, RackOwner>>;
  /** The grid each playing deck uses (null: deck not playing). */
  readonly grids: Readonly<Record<IntentSide, TransportGridSource | null>>;
  /** EMF-S24 (optional, absent in older records): the handover state; a teaser needs `none`. */
  readonly handover?: 'none' | 'preparing' | 'scheduled' | 'audible';
  /** EMF-S24 (optional): who holds each deck's playhead now (`you`: a manual jump, cue, loop, roll or nudge is prepared or running). */
  readonly moves?: Readonly<Record<IntentSide, 'none' | 'you' | 'dj'>>;
}

/** EMF-S24: a teaser the player scheduled (graph-clock frames; `shadowNative` is where the song resumes, as if never teased). */
export interface TeaserExecution {
  readonly side: IntentSide; readonly atFrame: number; readonly exitFrame: number; readonly endFrame: number;
  readonly startNative: number; readonly shadowNative: number;
}

/** The part of a player result the gate records (shape of `PerformResult`). */
export interface IntentExecution {
  readonly status: 'prepared' | 'applied' | 'cancelled' | 'refused';
  readonly reason: string;
  readonly fx?: {readonly slot: RackSlot; readonly atFrame: number; readonly closeFrame: number; readonly endFrame: number};
  readonly teaser?: TeaserExecution;
}

export interface IntentJournalEntry {
  readonly seq: number;
  readonly id: string;
  readonly op: 'request' | 'cancel';
  readonly frame: number;
  readonly intent: EngineIntent | null;
  /** The rack action an allowed request was resolved to (with seeded defaults filled in), or the teaser action. */
  readonly action: IntentAction | TeaserAction | null;
  readonly outcome: 'prepared' | 'refused' | 'cancelled';
  readonly reason: IntentRefusal | null;
  readonly detail: string;
  readonly fx: IntentExecution['fx'] | null;
  /** EMF-S24: present only for a teaser that was prepared, cancelled or refused after it was prepared. */
  readonly teaser?: TeaserExecution;
  /** The decision inputs, so the record replays exactly. */
  readonly context: IntentContext;
  /** What the executor answered (null when the gate refused before executing). */
  readonly execution: IntentExecution | null;
  /** For a cancel: the request id it withdrew. */
  readonly target?: string;
}

export interface IntentRecord {
  readonly schemaVersion: typeof INTENT_RECORD_VERSION;
  readonly seed: number;
  readonly policy: IntentPolicy;
  readonly entries: readonly IntentJournalEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const keysOnly = (value: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(value).every(key => allowed.includes(key));

/** Strict shape check (unknown keys refused, values from the allowed sets only). Returns a fresh copy or null. */
export function parseEngineIntent(value: unknown): EngineIntent | null {
  if (!isRecord(value) || (value.side !== 'a' && value.side !== 'b')) return null;
  const side = value.side;
  switch (value.kind) {
    case 'sweeten-echo':
      if (!keysOnly(value, ['kind', 'side', 'beats', 'delay'])) return null;
      if (value.beats !== undefined && value.beats !== 1 && value.beats !== 2) return null;
      if (value.delay !== undefined && value.delay !== 0.5 && value.delay !== 0.75) return null;
      return {kind: 'sweeten-echo', side, ...(value.beats !== undefined ? {beats: value.beats} : {}), ...(value.delay !== undefined ? {delay: value.delay} : {})};
    case 'sweeten-reverb':
      if (!keysOnly(value, ['kind', 'side', 'beats'])) return null;
      if (value.beats !== undefined && value.beats !== 1 && value.beats !== 2) return null;
      return {kind: 'sweeten-reverb', side, ...(value.beats !== undefined ? {beats: value.beats} : {})};
    case 'riser-into-drop':
      if (!keysOnly(value, ['kind', 'side', 'bars'])) return null;
      if (value.bars !== undefined && value.bars !== 2 && value.bars !== 4) return null;
      return {kind: 'riser-into-drop', side, ...(value.bars !== undefined ? {bars: value.bars} : {})};
    case 'impact-on-downbeat':
      return keysOnly(value, ['kind', 'side']) ? {kind: 'impact-on-downbeat', side} : null;
    case 'teaser-cue': {
      if (!keysOnly(value, ['kind', 'side', 'slot', 'beats', 'assetId', 'startSeconds', 'gainDb'])) return null;
      if (!(typeof value.slot === 'number' && Number.isInteger(value.slot) && value.slot >= 0 && value.slot < 8)) return null;
      if (value.beats !== undefined && value.beats !== 2 && value.beats !== 4) return null;
      if (value.assetId !== undefined && !(typeof value.assetId === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(value.assetId))) return null;
      if (value.startSeconds !== undefined && !(typeof value.startSeconds === 'number' && Number.isFinite(value.startSeconds)
        && value.startSeconds >= 0 && value.startSeconds <= 3600)) return null;
      if (value.gainDb !== undefined && !(typeof value.gainDb === 'number' && Number.isFinite(value.gainDb)
        && value.gainDb >= TEASER_LIMITS.minGainDb && value.gainDb <= TEASER_LIMITS.maxGainDb)) return null;
      if ((value.assetId === undefined) !== (value.startSeconds === undefined)) return null;
      return {kind: 'teaser-cue', side, slot: value.slot, ...(value.beats !== undefined ? {beats: value.beats} : {}),
        ...(value.assetId !== undefined ? {assetId: value.assetId as string, startSeconds: value.startSeconds as number} : {}),
        ...(value.gainDb !== undefined ? {gainDb: value.gainDb} : {})};
    }
    default:
      return null;
  }
}

/** Throws on a policy looser than INTENT_CAPS (or malformed); returns a frozen copy. */
export function checkIntentPolicy(policy: IntentPolicy): IntentPolicy {
  const fail = (why: string): never => { throw new Error(`Intent policy refused: ${why}`); };
  if (typeof policy?.enabled !== 'boolean') fail('enabled must be a boolean.');
  if (!(Number.isFinite(policy.minGapSeconds) && policy.minGapSeconds >= INTENT_CAPS.minGapSecondsFloor)) fail(`minGapSeconds must be at least ${INTENT_CAPS.minGapSecondsFloor}.`);
  if (!(Number.isFinite(policy.windowSeconds) && policy.windowSeconds >= INTENT_CAPS.windowSecondsFloor && policy.windowSeconds <= INTENT_CAPS.windowSecondsCeiling)) {
    fail(`windowSeconds must be ${INTENT_CAPS.windowSecondsFloor}-${INTENT_CAPS.windowSecondsCeiling}.`);
  }
  if (!(Number.isInteger(policy.sessionMax) && policy.sessionMax >= 0 && policy.sessionMax <= INTENT_CAPS.sessionMaxCeiling)) fail(`sessionMax must be 0-${INTENT_CAPS.sessionMaxCeiling}.`);
  const kinds: Record<string, boolean> = {}, perKindMax: Record<string, number> = {};
  for (const kind of INTENT_KINDS) {
    const on = policy.kinds?.[kind], max = policy.perKindMax?.[kind];
    if (typeof on !== 'boolean') fail(`kinds.${kind} must be a boolean.`);
    if (!(Number.isInteger(max) && max! >= 0 && max! <= INTENT_CAPS.perKindMaxCeiling)) fail(`perKindMax.${kind} must be 0-${INTENT_CAPS.perKindMaxCeiling}.`);
    kinds[kind] = on!; perKindMax[kind] = max!;
  }
  return Object.freeze({enabled: policy.enabled, kinds: Object.freeze(kinds) as IntentPolicy['kinds'], minGapSeconds: policy.minGapSeconds,
    windowSeconds: policy.windowSeconds, perKindMax: Object.freeze(perKindMax) as IntentPolicy['perKindMax'], sessionMax: policy.sessionMax});
}

/** mulberry32 step on (seed, seq): one reproducible draw in [0, 1) per request. */
export function intentDraw(seed: number, seq: number): number {
  let t = ((seed >>> 0) + Math.imul(seq >>> 0, 0x9e3779b9) + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** The rack action for an intent, unspecified fields chosen conservatively from the seeded draw. Null for `teaser-cue`. */
export function resolveIntent(intent: EngineIntent, draw: number): IntentAction | null {
  switch (intent.kind) {
    case 'sweeten-echo':
      // Bar-quantized throws (owner default); one beat open; 1/2 or 3/4 beat delay when not given.
      return {kind: 'echo-throw', side: intent.side, beats: intent.beats ?? 1, delay: intent.delay ?? (draw < 0.5 ? 0.5 : 0.75), quantize: 'bar'};
    case 'sweeten-reverb':
      return {kind: 'reverb-throw', side: intent.side, beats: intent.beats ?? 1, quantize: 'bar'};
    case 'riser-into-drop':
      return {kind: 'riser', side: intent.side, bars: intent.bars ?? 4};
    case 'impact-on-downbeat':
      return {kind: 'impact', side: intent.side, quantize: 'bar'};
    case 'teaser-cue':
      return null;
  }
}

/** EMF-S24: the teaser action for a teaser intent, or null when it names no incoming song and section (`not-wired`). */
export function resolveTeaser(intent: Extract<EngineIntent, {kind: 'teaser-cue'}>): TeaserAction | null {
  if (intent.assetId === undefined || intent.startSeconds === undefined) return null;
  return {kind: 'teaser', side: intent.side, slot: intent.slot, beats: intent.beats ?? TEASER_LIMITS.defaultBeats,
    assetId: intent.assetId, startSeconds: intent.startSeconds, gainDb: intent.gainDb ?? TEASER_LIMITS.defaultGainDb};
}

const MEASURED: readonly TransportGridSource[] = ['analysis', 'dossier'];
const RACK_REASONS: Readonly<Record<string, IntentRefusal>> = {'manual-owned': 'manual-owned', 'fx-off': 'fx-off', 'rate-cap': 'rate-cap',
  'over-cap': 'over-cap', busy: 'busy'};
function cloneContext(context: IntentContext): IntentContext {
  return {frame: context.frame, sampleRate: context.sampleRate, hold: context.hold, fxOff: context.fxOff,
    owners: {...context.owners}, grids: {...context.grids},
    ...(context.handover !== undefined ? {handover: context.handover} : {}), ...(context.moves !== undefined ? {moves: {...context.moves}} : {})};
}
type LiveIntent = {readonly kind: 'rack'; readonly fx: NonNullable<IntentExecution['fx']>} | {readonly kind: 'teaser'; readonly teaser: TeaserExecution};
const liveStart = (live: LiveIntent): number => live.kind === 'rack' ? live.fx.atFrame : live.teaser.atFrame;
const copyTeaser = (t: TeaserExecution): TeaserExecution => ({side: t.side, atFrame: t.atFrame, exitFrame: t.exitFrame, endFrame: t.endFrame,
  startNative: t.startNative, shadowNative: t.shadowNative});
const errorAnswer = (error: unknown): IntentExecution => ({status: 'refused', reason: `rack: ${error instanceof Error ? error.message : String(error)}`});
const prefixOf = (reason: string): string => /^([a-z-]+):/.exec(reason)?.[1] ?? '';
type RequestBase = {readonly seq: number; readonly id: string; readonly op: 'request'; readonly frame: number; readonly intent: EngineIntent | null; readonly context: IntentContext};
type Refuse = (reason: IntentRefusal, detail: string, action?: IntentAction | TeaserAction | null, execution?: IntentExecution | null) => IntentJournalEntry;

/**
 * One set's intent gate. It never schedules anything itself: `request` decides, and only an allowed request calls the
 * executor once (the DJ-owner rack entry, or the teaser entry). Rate limits count prepared intents only, including ones
 * later withdrawn.
 */
export class IntentGate {
  private policyNow: IntentPolicy;
  private readonly entries: IntentJournalEntry[] = [];
  private readonly prepared: {readonly id: string; readonly kind: IntentKind; readonly frame: number}[] = [];
  private live = new Map<string, LiveIntent>();
  private seq = 0;

  constructor(policy: IntentPolicy = DEFAULT_INTENT_POLICY, readonly seed = 1) {
    if (!Number.isSafeInteger(seed)) throw new Error('Intent seed must be a safe integer.');
    this.policyNow = checkIntentPolicy(policy);
  }

  get policy(): IntentPolicy { return this.policyNow; }
  /** The master off switch. Turning it off refuses new intents; already prepared ones stay cancellable. */
  setEnabled(enabled: boolean): void { this.policyNow = checkIntentPolicy({...this.policyNow, enabled}); }

  /**
   * Decide (and, only if allowed, execute) one intent. `executeTeaser` (EMF-S24) runs an allowed teaser; without it a teaser
   * is refused as `not-wired`.
   */
  request(intent: unknown, context: IntentContext, execute: (action: IntentAction) => IntentExecution,
    executeTeaser?: (action: TeaserAction) => IntentExecution): IntentJournalEntry {
    const seq = ++this.seq, id = `intent-${this.seed}-${seq}`, ctx = cloneContext(context);
    const parsed = parseEngineIntent(intent);
    const base: RequestBase = {seq, id, op: 'request', frame: ctx.frame, intent: parsed, context: ctx};
    const refuse: Refuse = (reason, detail, action = null, execution = null) =>
      this.log({...base, action, outcome: 'refused', reason, detail, fx: null, execution});
    if (!parsed) return refuse('invalid', 'Not a known intent shape.');
    if (!(Number.isSafeInteger(ctx.frame) && ctx.frame >= 0 && Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0)) return refuse('invalid', 'The audio clock frame or rate is invalid.');
    if (ctx.hold) return refuse('held', 'Hold is on: every engine intent is suppressed.');
    const policy = this.policyNow;
    if (!policy.enabled) return refuse('disabled', 'Engine intents are switched off.');
    if (!policy.kinds[parsed.kind]) return refuse('kind-disabled', `${parsed.kind} is switched off.`);
    if (parsed.kind === 'teaser-cue') return this.requestTeaser(parsed, ctx, policy, base, refuse, executeTeaser);
    const action = resolveIntent(parsed, intentDraw(this.seed, seq))!;
    if (ctx.fxOff) return refuse('fx-off', 'FX are off.', action);
    const grid = ctx.grids[parsed.side];
    if (!grid || !MEASURED.includes(grid)) {
      return refuse('no-measured-grid', grid ? `Deck ${parsed.side.toUpperCase()} uses the requested grid (not measured).` : `Deck ${parsed.side.toUpperCase()} is not playing.`, action);
    }
    const slot = INTENT_SLOTS[parsed.kind]!;
    if (ctx.owners[slot] === 'you') return refuse('manual-owned', `The ${slot} slot is leased by a manual action.`, action);
    const capped = this.capProblem(parsed.kind, ctx, policy);
    if (capped) return refuse(capped[0], capped[1], action);
    let execution: IntentExecution;
    try { execution = execute(action); } catch (error) { execution = errorAnswer(error); }
    execution = {status: execution.status, reason: execution.reason, ...(execution.fx ? {fx: {slot: execution.fx.slot, atFrame: execution.fx.atFrame,
      closeFrame: execution.fx.closeFrame, endFrame: execution.fx.endFrame}} : {})};
    if (execution.status !== 'prepared' || !execution.fx) return refuse(RACK_REASONS[prefixOf(execution.reason)] ?? 'rack', execution.reason, action, execution);
    this.prepared.push({id, kind: parsed.kind, frame: ctx.frame});
    this.live.set(id, {kind: 'rack', fx: execution.fx});
    return this.log({...base, action, outcome: 'prepared', reason: null, detail: execution.reason, fx: execution.fx, execution});
  }

  /** Session cap, minimum gap and per-kind window (prepared intents only), or null when within them. */
  private capProblem(kind: IntentKind, ctx: IntentContext, policy: IntentPolicy): [IntentRefusal, string] | null {
    const count = this.prepared.length;
    if (count >= policy.sessionMax) return ['over-cap', `At most ${policy.sessionMax} engine intents per set.`];
    const gap = Math.round(policy.minGapSeconds * ctx.sampleRate), window = Math.round(policy.windowSeconds * ctx.sampleRate);
    const last = this.prepared[count - 1];
    if (last && ctx.frame - last.frame < gap) return ['rate-cap', `At most one engine intent every ${policy.minGapSeconds} s.`];
    const recent = this.prepared.filter(p => p.kind === kind && ctx.frame - p.frame < window).length;
    if (recent >= policy.perKindMax[kind]) return ['rate-cap', `At most ${policy.perKindMax[kind]} ${kind} per ${policy.windowSeconds} s.`];
    return null;
  }

  /**
   * EMF-S24 teaser decision, after shape, Hold and both switches: a named source, FX on (the phone's FX off is the kill
   * switch for teasers too), a measured grid on the playing deck, no manual playhead move on it, no handover preparing,
   * scheduled or audible, then the caps. Only then the teaser executor runs once.
   */
  private requestTeaser(parsed: Extract<EngineIntent, {kind: 'teaser-cue'}>, ctx: IntentContext, policy: IntentPolicy, base: RequestBase,
    refuse: Refuse, executeTeaser?: (action: TeaserAction) => IntentExecution): IntentJournalEntry {
    const action = resolveTeaser(parsed);
    if (!action) return refuse('not-wired', 'A teaser needs the incoming song and the section to quote; a hot cue teaser without them is not wired.');
    if (ctx.fxOff) return refuse('fx-off', 'FX are off: teasers stop too.', action);
    const grid = ctx.grids[parsed.side];
    if (!grid || !MEASURED.includes(grid)) {
      return refuse('no-measured-grid', grid ? `Deck ${parsed.side.toUpperCase()} uses the requested grid (not measured).` : `Deck ${parsed.side.toUpperCase()} is not playing.`, action);
    }
    if (ctx.moves?.[parsed.side] === 'you') return refuse('manual-owned', `Deck ${parsed.side.toUpperCase()} has a manual playhead move.`, action);
    if (ctx.handover !== 'none') return refuse('busy', 'A handover is preparing, scheduled or audible (or its state is unknown): teasers wait.', action);
    const other = parsed.side === 'a' ? 'b' : 'a';
    if (ctx.grids[other] !== null) return refuse('busy', 'Both decks are audible: teasers never overlap a handover.', action);
    const capped = this.capProblem('teaser-cue', ctx, policy);
    if (capped) return refuse(capped[0], capped[1], action);
    if (!executeTeaser) return refuse('not-wired', 'No teaser executor was supplied.', action);
    let execution: IntentExecution;
    try { execution = executeTeaser(action); } catch (error) { execution = errorAnswer(error); }
    execution = {status: execution.status, reason: execution.reason, ...(execution.teaser ? {teaser: copyTeaser(execution.teaser)} : {})};
    if (execution.status !== 'prepared' || !execution.teaser) return refuse(RACK_REASONS[prefixOf(execution.reason)] ?? 'rack', execution.reason, action, execution);
    this.prepared.push({id: base.id, kind: 'teaser-cue', frame: ctx.frame});
    this.live.set(base.id, {kind: 'teaser', teaser: execution.teaser});
    return this.log({...base, action, outcome: 'prepared', reason: null, detail: execution.reason, fx: null, teaser: execution.teaser, execution});
  }

  /**
   * Withdraw a prepared intent before it is heard; refused once its effect has started (or is about to). A teaser is
   * withdrawn through `cancelTeaser` (EMF-S24).
   */
  cancel(id: string, context: IntentContext, cancel: (slot: RackSlot) => IntentExecution,
    cancelTeaser?: (side: IntentSide) => IntentExecution): IntentJournalEntry {
    const seq = ++this.seq, ctx = cloneContext(context), live = this.live.get(id);
    const base = {seq, id: `intent-${this.seed}-${seq}`, op: 'cancel' as const, frame: ctx.frame, intent: null, action: null, context: ctx, target: id};
    if (!live) return this.log({...base, outcome: 'refused', reason: 'invalid', detail: 'No prepared intent with that id.', fx: null, execution: null});
    const fx = live.kind === 'rack' ? live.fx : null, teaser = live.kind === 'teaser' ? {teaser: live.teaser} : {};
    if (ctx.frame >= liveStart(live)) {
      this.live.delete(id);
      return this.log({...base, outcome: 'refused', reason: 'too-late', detail: 'The effect has started; it plays out.', fx, ...teaser, execution: null});
    }
    let execution: IntentExecution;
    try {
      if (live.kind === 'rack') execution = cancel(live.fx.slot);
      else execution = cancelTeaser ? cancelTeaser(live.teaser.side) : {status: 'refused', reason: 'rack: no teaser canceller was supplied.'};
    } catch (error) { execution = errorAnswer(error); }
    execution = {status: execution.status, reason: execution.reason};
    if (execution.status !== 'cancelled') {
      const prefix = prefixOf(execution.reason);
      return this.log({...base, outcome: 'refused', reason: prefix === 'too-soon' || prefix === 'too-late' ? 'too-late' : RACK_REASONS[prefix] ?? 'rack',
        detail: execution.reason, fx, ...teaser, execution});
    }
    this.live.delete(id);
    return this.log({...base, outcome: 'cancelled', reason: null, detail: execution.reason, fx, ...teaser, execution});
  }

  /** Prepared intents not yet heard at `frame` (cancellable): `fx` for rack effects, `teaser` for teasers. */
  pending(frame: number): {readonly id: string; readonly atFrame: number; readonly fx?: NonNullable<IntentExecution['fx']>; readonly teaser?: TeaserExecution}[] {
    return [...this.live].filter(([, live]) => liveStart(live) > frame)
      .map(([id, live]) => live.kind === 'rack' ? {id, atFrame: live.fx.atFrame, fx: live.fx} : {id, atFrame: live.teaser.atFrame, teaser: live.teaser});
  }

  journal(): readonly IntentJournalEntry[] { return structuredClone(this.entries); }

  record(): IntentRecord {
    return {schemaVersion: INTENT_RECORD_VERSION, seed: this.seed, policy: structuredClone(this.policyNow), entries: this.journal()};
  }

  private log(entry: IntentJournalEntry): IntentJournalEntry {
    this.entries.push(entry);
    if (this.entries.length > INTENT_CAPS.journalMax) this.entries.splice(0, this.entries.length - INTENT_CAPS.journalMax);
    return structuredClone(entry);
  }
}

/**
 * Replays a record through a fresh gate: each entry's recorded context and executor answer are fed back in order, so the
 * replayed journal must equal the record's entries. Policy switches made during the original run are not journaled, so a
 * record replays exactly only when the policy did not change mid-run.
 */
export function replayIntentRecord(record: IntentRecord): IntentJournalEntry[] {
  if (record?.schemaVersion !== INTENT_RECORD_VERSION) throw new Error('Not an em.perform-intents.v1 record.');
  const gate = new IntentGate(record.policy, record.seed);
  const out: IntentJournalEntry[] = [];
  for (const entry of record.entries) {
    const answer = (): IntentExecution => {
      if (!entry.execution) throw new Error(`Replay diverged at ${entry.id}: the original never executed.`);
      return entry.execution;
    };
    out.push(entry.op === 'request' ? gate.request(entry.intent ?? {}, entry.context, answer, answer)
      : gate.cancel(entry.target ?? '', entry.context, answer, answer));
  }
  return out;
}

/** Read-only plain-word report of a record (one line per decision). */
export function intentReport(record: IntentRecord): string[] {
  const lines = [`Engine intents (${record.schemaVersion}, seed ${record.seed}, master switch ${record.policy.enabled ? 'on' : 'off'}): `
    + `${record.entries.filter(e => e.outcome === 'prepared').length} prepared, ${record.entries.filter(e => e.outcome === 'refused').length} refused, `
    + `${record.entries.filter(e => e.outcome === 'cancelled').length} cancelled. Nothing here is scheduled automatically: only the S24 performer requests intents, and only when its booth setting is on.`];
  for (const e of record.entries) {
    const what = e.op === 'cancel' ? `cancel ${e.target}` : e.intent ? `${e.intent.kind} on deck ${e.intent.side.toUpperCase()}` : 'invalid request';
    const when = e.fx ? ` (effect frames ${e.fx.atFrame}-${e.fx.endFrame})`
      : e.teaser ? ` (teaser frames ${e.teaser.atFrame}-${e.teaser.endFrame}, resumes at native ${e.teaser.shadowNative})` : '';
    lines.push(`#${e.seq} @${e.frame} ${what}: ${e.outcome}${e.reason ? ` [${e.reason}]` : ''}${when} - ${e.detail}`);
  }
  return lines;
}
