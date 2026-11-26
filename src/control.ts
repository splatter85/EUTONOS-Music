import type { MusicState, VersionRef } from './pack-types.js';
import type { ClockStamp } from './playable-source.js';

export const CONTROL_VERSION = 'em.control.v0' as const;
/** Manual queue bound; command receipts persist for the caller-owned session. */
export const CONTROL_LIMITS = Object.freeze({ queue: 32 });

interface RequestBase {
  readonly schemaVersion: typeof CONTROL_VERSION;
  readonly commandId: string;
  readonly expectedRevision: number;
  readonly source: 'manual' | 'automation';
}
export type TransportAction = 'play' | 'pause' | 'stop' | 'mute' | 'unmute';
/**
 * S22 increment 1 performance action on one deck (manual only): a quantized beat jump, cancelling a prepared
 * playhead move, or a 5 ms grid nudge. The DJ arbitrates against the transition phase before the player acts.
 */
export type PerformAction =
  | { readonly kind: 'jump'; readonly side: 'a' | 'b'; readonly beats: number; readonly quantize: 'beat' | 'bar' | 'off' }
  | { readonly kind: 'cancel'; readonly side: 'a' | 'b' }
  | { readonly kind: 'nudge'; readonly side: 'a' | 'b'; readonly steps: -1 | 1 }
  // S22 increment 2b (additive): hot cues, slip loops, beat roll and live nudge.
  | { readonly kind: 'cue-set'; readonly side: 'a' | 'b'; readonly slot: number; readonly snap: 'beat' | 'bar' | 'none' }
  | { readonly kind: 'cue-trigger'; readonly side: 'a' | 'b'; readonly slot: number; readonly quantize: 'beat' | 'bar' | 'off' }
  | { readonly kind: 'cue-clear'; readonly side: 'a' | 'b'; readonly slot: number }
  | { readonly kind: 'loop'; readonly side: 'a' | 'b'; readonly beats: number; readonly quantize: 'beat' | 'bar' | 'off' }
  | { readonly kind: 'roll'; readonly side: 'a' | 'b'; readonly division: number }
  | { readonly kind: 'release'; readonly side: 'a' | 'b' }
  | { readonly kind: 'live-nudge'; readonly side: 'a' | 'b'; readonly steps: -1 | 1 }
  | { readonly kind: 'live-nudge-reset'; readonly side: 'a' | 'b' }
  // S22 increment 3b (additive): beat-synced effect rack throws and one-shots, and FX off / on (no side: the whole rack).
  | { readonly kind: 'echo-throw'; readonly side: 'a' | 'b'; readonly beats: number; readonly delay: number; readonly quantize: 'beat' | 'bar' }
  | { readonly kind: 'reverb-throw'; readonly side: 'a' | 'b'; readonly beats: number; readonly quantize: 'beat' | 'bar' }
  | { readonly kind: 'riser'; readonly side: 'a' | 'b'; readonly bars: number }
  | { readonly kind: 'impact'; readonly side: 'a' | 'b'; readonly quantize: 'beat' | 'bar' }
  | { readonly kind: 'fx-off' }
  | { readonly kind: 'fx-on' };
/** S22 increment 3b: the rack actions (they never move a playhead). */
export type RackPerformAction = Extract<PerformAction, { kind: 'echo-throw' | 'reverb-throw' | 'riser' | 'impact' | 'fx-off' | 'fx-on' }>;
export type DeckPerformAction = Exclude<PerformAction, RackPerformAction>;
export const RACK_PERFORM_KINDS = ['echo-throw', 'reverb-throw', 'riser', 'impact', 'fx-off', 'fx-on'] as const;
export const isRackPerformAction = (action: PerformAction): action is RackPerformAction =>
  (RACK_PERFORM_KINDS as readonly string[]).includes(action.kind);
/** S22 increment 3b: throw lengths (whole beats the send stays open), echo delays (beat fractions), riser lengths (bars). */
export const PERFORM_THROW_BEATS = [1, 2, 4, 8] as const;
export const PERFORM_ECHO_DELAYS = [0.25, 0.5, 0.75, 1] as const;
export const PERFORM_RISER_BARS = [2, 4, 8] as const;
export const PERFORM_JUMP_BEATS = [1, 2, 4, 8, 16] as const;
/** S22 increment 2b: slip loop lengths in beats, and beat roll divisions (1/2, 1/4, 1/8 beat). */
export const PERFORM_LOOP_BEATS = [0.5, 1, 2, 4] as const;
export const PERFORM_ROLL_DIVISIONS = [2, 4, 8] as const;
export const PERFORM_CUE_SLOTS = 8;
export type ControlRequest = RequestBase & (
  | { readonly type: 'setState'; readonly state: MusicState }
  | { readonly type: 'requestGenre'; readonly genreId: string | null }
  | { readonly type: 'queueTrack'; readonly trackId: string }
  | { readonly type: 'cancelQueue'; readonly queueCommandId: string }
  /** S18: move one unstarted manual queue entry to a new zero-based position. */
  | { readonly type: 'reorderQueue'; readonly queueCommandId: string; readonly toIndex: number }
  | { readonly type: 'cancelNext' }
  | { readonly type: 'nextSong' }
  | { readonly type: 'hold'; readonly enabled: boolean }
  | { readonly type: 'transport'; readonly action: TransportAction }
  | { readonly type: 'perform'; readonly action: PerformAction }
);

/** Entries are already validated and eligible for this session by the caller.
 * Fixture-only assets require caller opt-in; this class is not an eligibility gate.
 */
export interface ControlCatalog {
  readonly tracks: readonly { readonly id: string; readonly available: boolean }[];
  readonly genres: readonly { readonly id: string; readonly available: boolean }[];
}
export interface RequestedState {
  readonly state: MusicState;
  readonly genreId: string | null;
  readonly hold: boolean;
  readonly transport: 'playing' | 'paused' | 'stopped';
  readonly muted: boolean;
  readonly nextRequests: number;
}
export interface QueueEntry {
  readonly commandId: string;
  readonly trackId: string;
}
export interface PreparedPlan {
  readonly forRevision: number;
  readonly source: VersionRef;
  readonly at: ClockStamp;
}
export interface AudibleState {
  readonly source: VersionRef | null;
  /** The target bound to this source when scheduled, if supported by its metadata. */
  readonly state: MusicState | null;
  readonly sources?: readonly VersionRef[];
  readonly transport: 'playing' | 'paused' | 'stopped';
  readonly muted: boolean;
  readonly at: ClockStamp;
}
export interface ControlSnapshot {
  readonly revision: number;
  readonly engineGeneration: number;
  readonly requested: RequestedState;
  readonly queue: readonly QueueEntry[];
  readonly planned: PreparedPlan | null;
  readonly audible: AudibleState | null;
}
export type RejectionCode = 'invalid-request' | 'id-conflict' | 'stale-revision'
  | 'manual-only' | 'held' | 'missing-track' | 'unavailable-track'
  | 'missing-genre' | 'unavailable-genre' | 'queue-full' | 'missing-queue-entry';
export type CommandReceipt =
  | { readonly commandId: string; readonly status: 'accepted'; readonly revision: number;
      readonly execution: 'pending'; readonly urgency: 'immediate' | 'musical-boundary' }
  | { readonly commandId: string; readonly status: 'rejected'; readonly revision: number;
      readonly code: RejectionCode };

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
}
const states: readonly MusicState[] = ['browse', 'explore', 'drive', 'surge', 'afterglow'];
const actions: readonly TransportAction[] = ['play', 'pause', 'stop', 'mute', 'unmute'];
const slot = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < PERFORM_CUE_SLOTS;
/** Strict shape check of a performance action (unknown keys refused). */
export function validPerformAction(value: unknown): value is PerformAction {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const a = value as Record<string, unknown>, keys = Object.keys(a).sort().join(',');
  if (a.kind === 'fx-off' || a.kind === 'fx-on') return keys === 'kind';
  if (a.side !== 'a' && a.side !== 'b') return false;
  switch (a.kind) {
    case 'jump': return keys === 'beats,kind,quantize,side' && typeof a.beats === 'number' && Number.isInteger(a.beats)
      && (PERFORM_JUMP_BEATS as readonly number[]).includes(Math.abs(a.beats)) && ['beat', 'bar', 'off'].includes(a.quantize as string);
    case 'cancel': return keys === 'kind,side';
    case 'nudge': case 'live-nudge': return keys === 'kind,side,steps' && (a.steps === 1 || a.steps === -1);
    case 'cue-set': return keys === 'kind,side,slot,snap' && slot(a.slot) && ['beat', 'bar', 'none'].includes(a.snap as string);
    case 'cue-trigger': return keys === 'kind,quantize,side,slot' && slot(a.slot) && ['beat', 'bar', 'off'].includes(a.quantize as string);
    case 'cue-clear': return keys === 'kind,side,slot' && slot(a.slot);
    case 'loop': return keys === 'beats,kind,quantize,side' && (PERFORM_LOOP_BEATS as readonly unknown[]).includes(a.beats)
      && ['beat', 'bar', 'off'].includes(a.quantize as string);
    case 'roll': return keys === 'division,kind,side' && (PERFORM_ROLL_DIVISIONS as readonly unknown[]).includes(a.division);
    case 'release': case 'live-nudge-reset': return keys === 'kind,side';
    case 'echo-throw': return keys === 'beats,delay,kind,quantize,side' && (PERFORM_THROW_BEATS as readonly unknown[]).includes(a.beats)
      && (PERFORM_ECHO_DELAYS as readonly unknown[]).includes(a.delay) && (a.quantize === 'beat' || a.quantize === 'bar');
    case 'reverb-throw': return keys === 'beats,kind,quantize,side' && (PERFORM_THROW_BEATS as readonly unknown[]).includes(a.beats)
      && (a.quantize === 'beat' || a.quantize === 'bar');
    case 'riser': return keys === 'bars,kind,side' && (PERFORM_RISER_BARS as readonly unknown[]).includes(a.bars);
    case 'impact': return keys === 'kind,quantize,side' && (a.quantize === 'beat' || a.quantize === 'bar');
    default: return false;
  }
}
function validRequest(request: ControlRequest): boolean {
  if (request.schemaVersion !== CONTROL_VERSION || typeof request.commandId !== 'string'
    || !request.commandId.trim() || request.commandId.length > 128
    || !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0
    || !['manual', 'automation'].includes(request.source)) return false;
  switch (request.type) {
    case 'setState': return states.includes(request.state);
    case 'requestGenre': return request.genreId === null || typeof request.genreId === 'string' && request.genreId.length > 0;
    case 'queueTrack': return typeof request.trackId === 'string' && request.trackId.length > 0;
    case 'cancelQueue': return typeof request.queueCommandId === 'string' && request.queueCommandId.length > 0;
    case 'reorderQueue': return typeof request.queueCommandId === 'string' && request.queueCommandId.length > 0
      && Number.isSafeInteger(request.toIndex) && request.toIndex >= 0 && request.toIndex < CONTROL_LIMITS.queue;
    case 'hold': return typeof request.enabled === 'boolean';
    case 'transport': return actions.includes(request.action);
    case 'nextSong': case 'cancelNext': return true;
    case 'perform': return validPerformAction(request.action);
    default: return false;
  }
}
function catalogMap(entries: ControlCatalog['tracks']): Map<string, boolean> {
  const result = new Map<string, boolean>();
  for (const entry of entries) {
    if (!entry.id || result.has(entry.id) || typeof entry.available !== 'boolean') {
      throw new Error('Catalog identifiers must be nonempty and unique.');
    }
    result.set(entry.id, entry.available);
  }
  return result;
}

/**
 * Pure in-memory acceptance/queue harness, not the DJ or an audio renderer.
 * Rejections and acceptances are retained for the caller-owned session lifetime,
 * with no eviction or arbitrary receipt limit that could block manual Stop/Mute.
 * The caller disposes of a session when finished; history does not survive restart.
 * Only explicitly reported renderer evidence changes audible state. There is no
 * server, expiry, durable deduplication, clock advancement or automatic execution.
 *
 * S01 Hold policy: freeze state and genre targets for manual and automated
 * requests. Queue, Next, transport and selection within the held target remain
 * available. Only manual Hold release is allowed; rejected intent is not resumed.
 */
export class ControlContract {
  private readonly tracks: Map<string, boolean>;
  private readonly genres: Map<string, boolean>;
  private readonly receipts = new Map<string, { body: string; receipt: CommandReceipt }>();
  private revision = 0;
  private requested: RequestedState = {
    state: 'browse', genreId: null, hold: false, transport: 'stopped', muted: false, nextRequests: 0,
  };
  private queue: QueueEntry[] = [];
  private planned: PreparedPlan | null = null;
  private audible: AudibleState | null = null;

  private generation: number;

  constructor(catalog: ControlCatalog, engineGeneration: number, initialState: MusicState = 'browse') {
    if (!Number.isSafeInteger(engineGeneration) || engineGeneration < 0) throw new Error('Invalid engine generation.');
    if (!states.includes(initialState)) throw new Error('Invalid initial state.');
    this.generation = engineGeneration;
    this.requested = {...this.requested, state: initialState};
    this.tracks = catalogMap(catalog.tracks);
    this.genres = catalogMap(catalog.genres);
  }

  get engineGeneration(): number { return this.generation; }

  /** Renderer replacement/Stop invalidates evidence, never caller retry identities. */
  adoptEngineGeneration(generation: number): void {
    if (!Number.isSafeInteger(generation) || generation < this.generation) throw new Error('stale-generation');
    if (generation === this.generation) return;
    this.generation = generation;
    this.planned = null;
    this.audible = null;
  }

  clearPrepared(): void { this.planned = null; }

  snapshot(): ControlSnapshot {
    return structuredClone({ revision: this.revision, engineGeneration: this.engineGeneration,
      requested: this.requested, queue: this.queue, planned: this.planned, audible: this.audible });
  }

  accept(request: ControlRequest): CommandReceipt {
    const body = canonical(request);
    const prior = this.receipts.get(request.commandId);
    // An exact retry must still succeed after the session has advanced.
    if (prior) return structuredClone(prior.body === body ? prior.receipt : this.reject(request, 'id-conflict'));
    const error = this.check(request);
    let receipt: CommandReceipt;
    if (error) receipt = this.reject(request, error);
    else {
      switch (request.type) {
        case 'setState': this.requested = { ...this.requested, state: request.state }; break;
        case 'requestGenre': this.requested = { ...this.requested, genreId: request.genreId }; break;
        case 'queueTrack': this.queue.push({ commandId: request.commandId, trackId: request.trackId }); break;
        case 'cancelQueue': this.queue = this.queue.filter(entry => entry.commandId !== request.queueCommandId); break;
        case 'reorderQueue': {
          const entry = this.queue.find(e => e.commandId === request.queueCommandId)!;
          const rest = this.queue.filter(e => e !== entry);
          rest.splice(request.toIndex, 0, entry);
          this.queue = rest;
          break;
        }
        case 'cancelNext': break; // execution owner decides whether a future plan can still be cancelled
        case 'perform': break; // the DJ arbitrates the phase and the player schedules (or refuses) on the audio clock
        case 'nextSong': this.requested = { ...this.requested, nextRequests: this.requested.nextRequests + 1 }; break;
        case 'hold': this.requested = { ...this.requested, hold: request.enabled }; break;
        case 'transport': {
          const action = request.action;
          this.requested = action === 'mute' || action === 'unmute'
            ? { ...this.requested, muted: action === 'mute' }
            : { ...this.requested, transport: action === 'play' ? 'playing' : action === 'pause' ? 'paused' : 'stopped' };
          break;
        }
      }
      this.revision += 1;
      this.planned = null;
      receipt = { commandId: request.commandId, status: 'accepted', revision: this.revision,
        execution: 'pending', urgency: request.type === 'transport' ? 'immediate' : 'musical-boundary' };
    }
    this.receipts.set(request.commandId, { body, receipt: structuredClone(receipt) });
    return receipt;
  }

  /** Selection precedence only; leaves the FIFO untouched until the caller commits it. */
  peekNext(automatedCandidate: string | null = null): string | null {
    const manual = this.queue[0];
    if (manual) return manual.trackId;
    return automatedCandidate !== null && this.tracks.get(automatedCandidate) === true ? automatedCandidate : null;
  }

  /** Caller acknowledges the FIFO head only after scheduling/execution ownership is established. */
  acknowledgeQueueHead(commandId: string, expectedRevision: number): void {
    if (expectedRevision !== this.revision) throw new Error('stale-revision');
    if (this.queue[0]?.commandId !== commandId) throw new Error('not-queue-head');
    this.queue.shift();
    this.revision += 1;
    this.planned = null;
  }

  /**
   * S18: a reserved entry may have been reordered away from the head before its scheduled
   * entry was reached. The caller removes exactly that entry once its audio has started.
   */
  acknowledgeQueueEntry(commandId: string, expectedRevision: number): void {
    if (expectedRevision !== this.revision) throw new Error('stale-revision');
    if (!this.queue.some(entry => entry.commandId === commandId)) throw new Error('missing-queue-entry');
    this.queue = this.queue.filter(entry => entry.commandId !== commandId);
    this.revision += 1;
    this.planned = null;
  }

  /** Explicit owner-supplied plan; this does not choose or schedule any audio. */
  reportPrepared(plan: PreparedPlan): void {
    if (plan.forRevision !== this.revision) throw new Error('stale-revision');
    this.checkStamp(plan.at);
    this.planned = structuredClone(plan);
  }

  /** Only a renderer may call this with observed evidence; acceptance never calls it. */
  reportAudible(state: AudibleState): void {
    this.checkStamp(state.at);
    if (this.audible && state.at.frame < this.audible.at.frame) throw new Error('stale-audible-frame');
    this.audible = structuredClone(state);
  }

  private checkStamp(at: ClockStamp): void {
    if (at.engineGeneration !== this.engineGeneration) throw new Error('stale-generation');
    if (!Number.isSafeInteger(at.frame) || at.frame < 0) throw new Error('invalid-frame');
  }
  private reject(request: ControlRequest, code: RejectionCode): CommandReceipt {
    return { commandId: request.commandId, status: 'rejected', revision: this.revision, code };
  }
  private check(request: ControlRequest): RejectionCode | null {
    if (!validRequest(request)) return 'invalid-request';
    if (request.expectedRevision !== this.revision) return 'stale-revision';
    if (request.source !== 'manual' && ['hold', 'transport', 'queueTrack', 'nextSong', 'cancelQueue', 'cancelNext', 'reorderQueue', 'perform'].includes(request.type)) return 'manual-only';
    if (this.requested.hold && (request.type === 'setState' || request.type === 'requestGenre')) return 'held';
    if (request.type === 'queueTrack') {
      if (!this.tracks.has(request.trackId)) return 'missing-track';
      if (!this.tracks.get(request.trackId)) return 'unavailable-track';
      if (this.queue.length >= CONTROL_LIMITS.queue) return 'queue-full';
    }
    if (request.type === 'cancelQueue' && !this.queue.some(entry => entry.commandId === request.queueCommandId)) return 'missing-queue-entry';
    if (request.type === 'reorderQueue') {
      if (!this.queue.some(entry => entry.commandId === request.queueCommandId)) return 'missing-queue-entry';
      if (request.toIndex >= this.queue.length) return 'invalid-request';
    }
    if (request.type === 'requestGenre' && request.genreId !== null) {
      if (!this.genres.has(request.genreId)) return 'missing-genre';
      if (!this.genres.get(request.genreId)) return 'unavailable-genre';
    }
    return null;
  }
}
