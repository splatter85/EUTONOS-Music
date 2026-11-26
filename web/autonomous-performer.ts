/**
 * EMF-S24: the autonomous performer. Pure, seeded and Node-testable: no timers, no clocks read, no audio. A caller (the
 * Studio's Auto tick) hands it one `PerformerInput` snapshot at a time and a port that reaches `DeterministicDj.engineIntent`
 * / `cancelEngineIntent`; every gesture goes through the S22 intent gate (`web/perform-intents.ts`), which still decides
 * Hold, FX off, measured grids, manual leases and caps on its own.
 *
 * It acts only when the booth setting `autonomousPerformance` is on AND Auto (set mode) runs. With the setting off it never
 * calls the port, so the DJ's output is exactly what it was without a performer. Hold, FX off, Auto off or the setting off
 * withdraw every intent that is not yet audible and request nothing.
 *
 * Gestures (heuristics over the analysed sections, not musical claims):
 * - sweetening: an echo or reverb throw (seeded choice) on the last bar of a section (a phrase end) or the engine's best
 *   exit; a riser that resolves on a drop's first downbeat; an impact on a drop's first downbeat. At most ONE per song
 *   (one per transition window).
 * - teaser: a 2-beat preview of the next song's loudest section on the playing deck, only inside the engine's teaser
 *   windows, only while no handover is preparing, scheduled or audible, at most one per `teaserEverySongs` songs (never
 *   on the opening song). The player returns to the shadow position.
 *
 * Every acting tick is recorded with the gate's own `em.perform-intents.v1` journal, so a record replays exactly
 * (`replayPerformerRecord`). Learning from ratings is NOT wired (later work).
 */
import {checkIntentPolicy, intentDraw, IntentGate, type EngineIntent, type IntentJournalEntry, type IntentKind, type IntentPolicy,
  type IntentRecord, type IntentSide} from './perform-intents.js';

export const PERFORMER_RECORD_VERSION = 'em.autonomous-performer.v1' as const;
export const PERFORMER_KINDS = ['echo', 'reverb', 'riser', 'impact', 'teaser'] as const;
export type PerformerKind = typeof PERFORMER_KINDS[number];

/** Conservative defaults, far below the S22 caps (gap floor 4 s, 4 of a kind per window, 64 per set). */
export const PERFORMER_DEFAULTS = Object.freeze({
  /** Seconds between any two performer gestures (S22 floor: 4). */
  minGapSeconds: 16,
  /** Per-kind window (seconds) and the most gestures of one kind in it. */
  windowSeconds: 120,
  perKindMax: 1,
  /** Most gestures in one set (S22 ceiling: 64). */
  sessionMax: 12,
  /** At most one teaser per this many songs. */
  teaserEverySongs: 4,
  teaserBeats: 2 as const,
  teaserGainDb: -6,
  riserBars: 4 as const,
  /** A target matches the next bar line within this fraction of a bar. */
  barTolerance: 0.5,
  /** No teaser in the last bars of a song (the handover region). */
  teaserTailBars: 16,
  /** Most recorded inputs and decisions kept (older ones drop; replay then covers the kept tail only). */
  recordMax: 2048,
});

export interface PerformerOptions {
  readonly seed?: number;
  /** Per-kind switches (all on by default; the booth setting is the master switch). */
  readonly kinds?: Partial<Record<PerformerKind, boolean>>;
  readonly teaserEverySongs?: number;
}

/** The performer's gate policy (enabled: the booth setting gates every call before the gate sees it). */
export function performerPolicy(kinds: Readonly<Record<PerformerKind, boolean>>): IntentPolicy {
  const d = PERFORMER_DEFAULTS, max = d.perKindMax;
  return checkIntentPolicy({enabled: true,
    kinds: {'sweeten-echo': kinds.echo, 'sweeten-reverb': kinds.reverb, 'riser-into-drop': kinds.riser, 'impact-on-downbeat': kinds.impact, 'teaser-cue': kinds.teaser},
    minGapSeconds: d.minGapSeconds, windowSeconds: d.windowSeconds,
    perKindMax: {'sweeten-echo': max, 'sweeten-reverb': max, 'riser-into-drop': max, 'impact-on-downbeat': max, 'teaser-cue': max},
    sessionMax: d.sessionMax});
}

/** The playing deck (exactly one deck playing), in the song's own seconds. */
export interface PerformerDeck {
  readonly side: IntentSide; readonly assetId: string;
  /** Graph-clock frame of the next bar line at least 100 ms ahead, and its song seconds. */
  readonly nextBarFrame: number; readonly nextBarSeconds: number;
  readonly barSeconds: number; readonly songSeconds: number;
  readonly measured: boolean;
}
/** Structure targets for the playing song (song seconds), derived from the engine hooks by `performerPlan`. */
export interface PerformerPlan {
  readonly fromAssetId: string;
  readonly toAssetId: string | null;
  /** Section ends (phrase ends) and the engine's best exit. */
  readonly phraseEnds: readonly number[];
  /** First downbeat of each drop section. */
  readonly drops: readonly number[];
  readonly teaserWindows: readonly {readonly startSeconds: number; readonly endSeconds: number}[];
  /** Where in the next song a teaser quotes (its loudest section), or null. */
  readonly teaserSource: {readonly startSeconds: number} | null;
}
export interface PerformerInput {
  /** Graph-clock frame now. */
  readonly frame: number;
  /** The booth setting (master switch). */
  readonly enabled: boolean;
  /** Auto / set mode is on. */
  readonly auto: boolean;
  readonly hold: boolean;
  readonly fxOff: boolean;
  /** A manual effect leases a rack slot or a manual playhead move owns a deck. */
  readonly manual: boolean;
  readonly handover: 'none' | 'preparing' | 'scheduled' | 'audible';
  readonly deck: PerformerDeck | null;
  readonly plan: PerformerPlan | null;
}
/** How the performer reaches the DJ (DeterministicDj satisfies it). */
export interface PerformerPort {
  engineIntent(gate: IntentGate, intent: EngineIntent): IntentJournalEntry;
  cancelEngineIntent(gate: IntentGate, id: string): IntentJournalEntry;
}
export type PerformerWhy = 'phrase-end' | 'drop-riser' | 'drop-impact' | 'teaser-window' | 'off' | 'auto-off' | 'held' | 'fx-off';
export interface PerformerDecision {
  readonly seq: number; readonly frame: number; readonly song: number; readonly assetId: string | null;
  readonly op: 'request' | 'withdraw';
  readonly why: PerformerWhy;
  readonly kind: IntentKind | null;
  /** The gate's journal id for the request or cancel, and the request id a withdraw targets. */
  readonly entryId: string; readonly target?: string;
  readonly outcome: IntentJournalEntry['outcome'];
  readonly reason: IntentJournalEntry['reason'];
  /** Effect (or teaser) start frame the gate recorded, or null. */
  readonly atFrame: number | null;
}
export interface PerformerRecord {
  readonly schemaVersion: typeof PERFORMER_RECORD_VERSION;
  readonly seed: number;
  readonly kinds: Readonly<Record<PerformerKind, boolean>>;
  readonly teaserEverySongs: number;
  /** The inputs that changed the performer's state or made it call the port (others are no-ops and are not kept). */
  readonly inputs: readonly PerformerInput[];
  readonly decisions: readonly PerformerDecision[];
  readonly intents: IntentRecord;
}

const round3 = (x: number): number => Math.round(x * 1000) / 1000;
/** Structural subset of engine-hooks@1 opportunities the plan reads. */
export interface PerformerOpportunitiesLike {
  readonly sections: {readonly from: readonly {readonly startSeconds: number; readonly endSeconds: number; readonly label: string | null}[]};
  readonly teaser: {readonly sources: readonly {readonly startSeconds: number}[]; readonly windows: readonly {readonly startSeconds: number; readonly endSeconds: number}[]};
  readonly sweeten: {readonly exitSeconds: number | null};
}
/** The performer's targets from the engine hooks (pure). The song's final section end is not a phrase end. */
export function performerPlan(view: {readonly fromAssetId: string; readonly toAssetId: string | null; readonly opportunities: PerformerOpportunitiesLike}): PerformerPlan {
  const from = view.opportunities.sections.from, last = from.length ? Math.max(...from.map(s => s.endSeconds)) : 0;
  const ends = from.map(s => s.endSeconds).filter(e => e < last - 1e-6);
  const exit = view.opportunities.sweeten.exitSeconds;
  const phraseEnds = [...new Set([...ends, ...(exit !== null ? [exit] : [])].map(round3))].sort((x, y) => x - y);
  const drops = [...new Set(from.filter(s => s.label === 'drop' && s.startSeconds > 1e-6).map(s => round3(s.startSeconds)))].sort((x, y) => x - y);
  const source = view.opportunities.teaser.sources[0];
  return {fromAssetId: view.fromAssetId, toAssetId: view.toAssetId, phraseEnds, drops,
    teaserWindows: view.opportunities.teaser.windows.map(w => ({startSeconds: w.startSeconds, endSeconds: w.endSeconds})),
    teaserSource: source && view.toAssetId ? {startSeconds: source.startSeconds} : null};
}

const allOn = (): Record<PerformerKind, boolean> => ({echo: true, reverb: true, riser: true, impact: true, teaser: true});
const copyInput = (i: PerformerInput): PerformerInput => structuredClone(i);

export class AutonomousPerformer {
  readonly gate: IntentGate;
  readonly seed: number;
  readonly kinds: Readonly<Record<PerformerKind, boolean>>;
  readonly teaserEverySongs: number;
  private song = 0;
  private songId: string | null = null;
  private sweetened = false;
  private lastTeaserSong = -Infinity;
  private lastTriedBar = -1;
  private seq = 0;
  private readonly inputs: PerformerInput[] = [];
  private readonly decisionLog: PerformerDecision[] = [];

  constructor(options: PerformerOptions = {}) {
    const seed = options.seed ?? 1;
    if (!Number.isSafeInteger(seed)) throw new Error('Performer seed must be a safe integer.');
    const every = options.teaserEverySongs ?? PERFORMER_DEFAULTS.teaserEverySongs;
    if (!(Number.isInteger(every) && every >= 2 && every <= 64)) throw new Error('teaserEverySongs must be 2-64.');
    this.seed = seed; this.teaserEverySongs = every;
    this.kinds = Object.freeze({...allOn(), ...(options.kinds ?? {})});
    this.gate = new IntentGate(performerPolicy(this.kinds), seed);
  }

  /** Songs seen since the set started (1 = the opening song). */
  get songs(): number { return this.song; }
  decisions(): readonly PerformerDecision[] { return structuredClone(this.decisionLog); }

  /**
   * One decision step. Returns the decisions it made (usually none). With the setting off, Auto off, Hold or FX off it only
   * withdraws not-yet-audible intents. It never requests while a manual action owns a slot or deck, while another of its
   * intents is still pending, or without a measured grid and a plan for the playing song.
   */
  tick(input: PerformerInput, port: PerformerPort): PerformerDecision[] {
    const made: PerformerDecision[] = [];
    let changed = false;
    const stop: PerformerWhy | null = !input.enabled ? 'off' : !input.auto ? 'auto-off' : input.hold ? 'held' : input.fxOff ? 'fx-off' : null;
    if (stop) {
      for (const pending of this.gate.pending(input.frame)) {
        const entry = port.cancelEngineIntent(this.gate, pending.id);
        made.push(this.decide(input, 'withdraw', stop, null, entry, pending.id));
      }
      return this.finish(input, made, false);
    }
    const deck = input.deck;
    if (deck && deck.assetId !== this.songId) {
      this.songId = deck.assetId; this.song++; this.sweetened = false; this.lastTriedBar = -1; changed = true;
    }
    if (!deck || !deck.measured || input.manual || input.handover === 'audible') return this.finish(input, made, changed);
    const plan = input.plan;
    if (!plan || plan.fromAssetId !== deck.assetId) return this.finish(input, made, changed);
    if (this.gate.pending(input.frame).length) return this.finish(input, made, changed);
    if (deck.nextBarFrame === this.lastTriedBar) return this.finish(input, made, changed);
    const choice = this.choose(input, deck, plan);
    if (!choice) return this.finish(input, made, changed);
    this.lastTriedBar = deck.nextBarFrame;
    const entry = port.engineIntent(this.gate, choice.intent);
    if (entry.outcome === 'prepared') {
      if (choice.intent.kind === 'teaser-cue') this.lastTeaserSong = this.song; else this.sweetened = true;
    }
    made.push(this.decide(input, 'request', choice.why, choice.intent.kind, entry));
    return this.finish(input, made, true);
  }

  /** The gesture for this bar, or null. Sweetening first (one per song), then a teaser. */
  private choose(input: PerformerInput, deck: PerformerDeck, plan: PerformerPlan): {intent: EngineIntent; why: PerformerWhy} | null {
    const bar = deck.barSeconds, tol = bar * PERFORMER_DEFAULTS.barTolerance, at = deck.nextBarSeconds, side = deck.side;
    const near = (target: number): boolean => Math.abs(at - target) < tol;
    const k = this.kinds;
    if (!this.sweetened) {
      const riserBars = PERFORMER_DEFAULTS.riserBars;
      if (k.riser && plan.drops.some(d => d - riserBars * bar > 0 && near(d - riserBars * bar))) {
        return {intent: {kind: 'riser-into-drop', side, bars: riserBars}, why: 'drop-riser'};
      }
      if (k.impact && plan.drops.some(near)) return {intent: {kind: 'impact-on-downbeat', side}, why: 'drop-impact'};
      if ((k.echo || k.reverb) && plan.phraseEnds.some(e => near(e - bar))) {
        const echo = k.echo && (!k.reverb || intentDraw(this.seed, this.song) < 0.5);
        return {intent: echo ? {kind: 'sweeten-echo', side} : {kind: 'sweeten-reverb', side}, why: 'phrase-end'};
      }
    }
    const teaserBars = PERFORMER_DEFAULTS.teaserBeats / 4;
    if (k.teaser && input.handover === 'none' && plan.toAssetId && plan.teaserSource && this.song >= 2
      && this.song - this.lastTeaserSong >= this.teaserEverySongs
      && at < deck.songSeconds - PERFORMER_DEFAULTS.teaserTailBars * bar
      && plan.teaserWindows.some(w => at >= w.startSeconds && at + (teaserBars + 1) * bar <= w.endSeconds)) {
      return {intent: {kind: 'teaser-cue', side, slot: 0, beats: PERFORMER_DEFAULTS.teaserBeats, assetId: plan.toAssetId,
        startSeconds: round3(plan.teaserSource.startSeconds), gainDb: PERFORMER_DEFAULTS.teaserGainDb}, why: 'teaser-window'};
    }
    return null;
  }

  private decide(input: PerformerInput, op: 'request' | 'withdraw', why: PerformerWhy, kind: IntentKind | null, entry: IntentJournalEntry, target?: string): PerformerDecision {
    return {seq: ++this.seq, frame: input.frame, song: this.song, assetId: input.deck?.assetId ?? null, op, why, kind, entryId: entry.id,
      ...(target !== undefined ? {target} : {}), outcome: entry.outcome, reason: entry.reason,
      atFrame: entry.fx?.atFrame ?? entry.teaser?.atFrame ?? null};
  }

  private finish(input: PerformerInput, made: PerformerDecision[], changed: boolean): PerformerDecision[] {
    if (changed || made.length) {
      this.inputs.push(copyInput(input));
      this.decisionLog.push(...made);
      const max = PERFORMER_DEFAULTS.recordMax;
      if (this.inputs.length > max) this.inputs.splice(0, this.inputs.length - max);
      if (this.decisionLog.length > max) this.decisionLog.splice(0, this.decisionLog.length - max);
    }
    return made;
  }

  record(): PerformerRecord {
    return {schemaVersion: PERFORMER_RECORD_VERSION, seed: this.seed, kinds: {...this.kinds}, teaserEverySongs: this.teaserEverySongs,
      inputs: structuredClone(this.inputs), decisions: this.decisions(), intents: this.gate.record()};
  }
}

/**
 * Replays a performer record: a fresh performer with the same seed and switches is fed the recorded inputs, and its port
 * answers each gate call with the recorded context and executor answer (in order). The replayed record must equal the
 * original. Exact only for a record that was never truncated (`recordMax`, the gate's 512-entry journal).
 */
export function replayPerformerRecord(record: PerformerRecord): PerformerRecord {
  if (record?.schemaVersion !== PERFORMER_RECORD_VERSION) throw new Error('Not an em.autonomous-performer.v1 record.');
  const performer = new AutonomousPerformer({seed: record.seed, kinds: record.kinds, teaserEverySongs: record.teaserEverySongs});
  const entries = record.intents.entries;
  let next = 0;
  const take = (op: 'request' | 'cancel'): IntentJournalEntry => {
    const entry = entries[next++];
    if (!entry || entry.op !== op) throw new Error(`Replay diverged at gate call ${next}.`);
    return entry;
  };
  const answer = (entry: IntentJournalEntry) => () => {
    if (!entry.execution) throw new Error(`Replay diverged at ${entry.id}: the original never executed.`);
    return entry.execution;
  };
  const port: PerformerPort = {
    engineIntent: (gate, intent) => { const e = take('request'); return gate.request(intent, e.context, answer(e), answer(e)); },
    cancelEngineIntent: (gate, id) => { const e = take('cancel'); return gate.cancel(id, e.context, answer(e), answer(e)); },
  };
  for (const input of record.inputs) performer.tick(input, port);
  return performer.record();
}

/** One plain status line for the Studio (read-only). */
export function performerStatus(performer: AutonomousPerformer | null, enabled: boolean, auto: boolean): string {
  if (!enabled) return 'Autonomous performer off (booth setting). The DJ only mixes.';
  if (!auto) return 'Autonomous performer on, waiting for Auto: it acts only while Auto runs.';
  if (!performer) return 'Autonomous performer on, starting.';
  const decisions = performer.decisions(), requests = decisions.filter(d => d.op === 'request');
  const prepared = requests.filter(d => d.outcome === 'prepared');
  const teasers = prepared.filter(d => d.kind === 'teaser-cue').length, sweet = prepared.length - teasers;
  const last = decisions.at(-1);
  const lastText = last ? ` Last: ${last.op === 'withdraw' ? `withdrew ${last.target} (${last.why})` : `${last.kind} for ${last.why}`}: ${last.outcome}${last.reason ? ` [${last.reason}]` : ''}.` : '';
  return `Autonomous performer on: ${sweet} sweetening${sweet === 1 ? '' : 's'} and ${teasers} teaser${teasers === 1 ? '' : 's'} prepared this set `
    + `(at most one sweetening per song, one teaser per ${performer.teaserEverySongs} songs). Hold or FX off stops it.${lastText}`;
}
