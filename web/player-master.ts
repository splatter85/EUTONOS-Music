/**
 * EMF-S22 increment 3b: the set player's master graph, shared by `SmallPlayer` (src/player.ts) and the Chromium check
 * (scripts/rack-browser-check.ts) so both use exactly the same topology.
 *
 *   deck A lifetime + deck A echo return -> deckOut.a ┐
 *   deck B lifetime + deck B echo return -> deckOut.b ┴-> preMaster ┐
 *   rack wet (echo + reverb) + (riser + impact) -> trim -3 dB -------┴-> rack.input -> true-peak limiter -> rack.output
 *   rack.output -> output (volume / mute) -> destination (+ the S17 stream tap)
 *
 * Every junction is a binary summing tree: no node input receives more than two connections, so Chromium's
 * unspecified summing order cannot change float results and OfflineAudioContext renders are bit-reproducible.
 * Until the limiter worklet has loaded, preMaster feeds `output` directly (the pre-S22 dry path); the player waits for
 * `ready` before it starts a song, so the switch never happens while music plays. If the worklet fails to load, or
 * errors later, the rack routes preMaster straight to its output (FxRack's own bypass): the dry path is unchanged.
 * Per-deck rack sends tap each deck after its lifetime gain (post-fader). Listening is NOT TESTED.
 */
import {DeckMixer, type DeckId} from './deck-mixer.js';
import {FxRack, type LimiterLoader, type RackSlot, type RackOwner} from './fx-rack.js';

export const RACK_SOURCE_IDS: Readonly<Record<DeckId, string>> = Object.freeze({a: 'deck-a', b: 'deck-b'});
/** A worklet that has not loaded after this long is abandoned; the dry path stays. */
export const RACK_LOAD_TIMEOUT_MS = 5000;

export interface PlayerMasterOptions {
  readonly loadLimiter?: LimiterLoader;
  readonly reverbSeed?: number;
  readonly loadTimeoutMs?: number;
}
export type RackStatus = 'loading' | 'active' | 'disabled';
export interface MasterRackState {
  readonly status: RackStatus;
  /** Why the rack (and with it the limiter) is out of the path, or null while it is active or loading. */
  readonly disabledReason: string | null;
  readonly fxOff: boolean;
  /** Constant limiter delay that every path (decks, effects, stream tap) shares; 0 when the limiter is bypassed. */
  readonly latencyFrames: number;
  readonly owners: Readonly<Record<RackSlot, RackOwner>>;
  readonly busyUntil: Readonly<Partial<Record<RackSlot, number>>>;
}

export class PlayerMaster {
  readonly decks: DeckMixer;
  readonly preMaster: GainNode;
  readonly deckOut: Readonly<Record<DeckId, GainNode>>;
  /** Resolves once the rack is in the path (enabled or bypassed), or null when it could not be inserted. Never rejects. */
  readonly ready: Promise<FxRack | null>;
  private rackValue: FxRack | null = null;
  private failure: string | null = null;
  private released = false;

  constructor(private readonly context: BaseAudioContext, private readonly output: AudioNode, options: PlayerMasterOptions = {}) {
    const a = context.createGain(), b = context.createGain();
    this.deckOut = {a, b};
    this.preMaster = context.createGain();
    this.decks = new DeckMixer(context, a, b);
    a.connect(this.preMaster); b.connect(this.preMaster);
    this.preMaster.connect(output);
    this.ready = this.insert(options);
  }

  private async insert(options: PlayerMasterOptions): Promise<FxRack | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let creating: Promise<FxRack>;
    try {
      creating = FxRack.create(this.context, this.output, {
        ...(options.loadLimiter ? {loadLimiter: options.loadLimiter} : {}),
        ...(options.reverbSeed !== undefined ? {reverbSeed: options.reverbSeed} : {})});
    } catch (error) { this.failure = `Rack could not be created: ${error instanceof Error ? error.message : String(error)}`; return null; }
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), options.loadTimeoutMs ?? RACK_LOAD_TIMEOUT_MS); });
    let rack: FxRack | null;
    try { rack = await Promise.race([creating, timeout]); }
    catch (error) { rack = null; this.failure = `Rack could not be created: ${error instanceof Error ? error.message : String(error)}`; }
    finally { if (timer !== undefined) clearTimeout(timer); }
    if (!rack) {
      this.failure ??= 'The limiter worklet did not load in time; the dry path stays.';
      void creating.then(late => late.release()).catch(() => undefined);
      return null;
    }
    if (this.released) { rack.release(); return null; }
    // Insert: preMaster -> rack.input first, then remove the direct path; both happen in one synchronous turn.
    try { this.preMaster.connect(rack.input); }
    catch (error) { rack.release(); this.failure = `Rack could not be inserted: ${error instanceof Error ? error.message : String(error)}`; return null; }
    try { this.preMaster.disconnect(this.output); }
    catch (error) {
      try { this.preMaster.disconnect(rack.input); } catch { /* keep the dry path below */ }
      rack.release(); this.failure = `Rack could not be inserted: ${error instanceof Error ? error.message : String(error)}`;
      return null;
    }
    if (rack.enabled) {
      for (const side of ['a', 'b'] as const) rack.connectSource(RACK_SOURCE_IDS[side], this.decks[side].postLifetimeTap());
    }
    this.rackValue = rack;
    return rack;
  }

  get rack(): FxRack | null { return this.rackValue; }

  /** The limiter delay every path shares right now (0 while loading, disabled or bypassed). */
  get latencyFrames(): number { return this.rackValue?.enabled ? this.rackValue.latencyFrames : 0; }

  state(): MasterRackState {
    const rack = this.rackValue;
    if (!rack) {
      const loading = this.failure === null && !this.released;
      return {status: loading ? 'loading' : 'disabled', disabledReason: loading ? null : this.failure ?? 'The player is closed.',
        fxOff: false, latencyFrames: 0, owners: {echo: 'dj', reverb: 'dj', riser: 'dj', impact: 'dj'}, busyUntil: {}};
    }
    const snap = rack.snapshot();
    return {status: snap.enabled ? 'active' : 'disabled', disabledReason: snap.enabled ? null : snap.disabledReason ?? 'The rack is released.',
      fxOff: snap.fxOff, latencyFrames: this.latencyFrames, owners: snap.owners, busyUntil: snap.busyUntil};
  }

  /** Stops everything the rack has scheduled (sends closed, wet faded within 50 ms) without leaving FX off. */
  clearEffects(): void {
    const rack = this.rackValue;
    if (!rack?.enabled || rack.fxOffActive) return;
    if (rack.fxOff().status === 'off') rack.fxOn();
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.rackValue?.release();
    this.decks.release();
    for (const node of [this.deckOut.a, this.deckOut.b, this.preMaster]) { try { node.disconnect(); } catch { /* already */ } }
  }
}
