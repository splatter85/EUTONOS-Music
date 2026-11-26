/**
 * Browser-side holder of the pinned handovers (EMF-S23 transition editor). Same pattern as the hot cue store: localStorage
 * is a per-browser cache; the PC file (written only by the phone relay) is the record whenever the relay is reachable.
 * Merge is per pair and newest `updatedAt` wins, both here and on the relay; an unconfirmed edit is "pending" and is pushed
 * only while it is newer than the PC copy. Unpinning writes a tombstone (`active: false`) so it travels like any edit.
 * No UI and no audio here.
 */
import {
  activePin, isPinPairKey, mergeTransitionPins, parseTransitionPins, parseTransitionPinsDoc, pinFromCandidate, pinPairKey, timeOf,
  TRANSITION_PINS_ENVELOPE, unpinned, type CandidateSpecLike, type PinLookup, type TransitionPin, type TransitionPins,
} from './transition-pins.js';

export const TRANSITION_PIN_CACHE_KEY = 'eutonos-music.transition-pins.v1';
const CACHE_VERSION = 'em.transition-pins-cache.v1';
export type PinSaveOutcome = 'saved' | 'queued' | 'local';
export interface KeyValueStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }
export interface TransitionPinStoreOptions {
  /** Full URL of the pins endpoint (`<relay>/api/dj/pins`); null = browser only. */
  readonly endpoint: string | null;
  readonly token?: string | null;
  readonly storage?: KeyValueStorage | null;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  readonly onChange?: () => void;
}

export class TransitionPinStore {
  private pins: TransitionPins = {};
  private pendingPairs: Record<string, string> = {};
  private rev = 0;
  private busy: Promise<void> | null = null;
  lastProblem = '';
  private readonly storage: KeyValueStorage | null;
  private readonly doFetch: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: TransitionPinStoreOptions) {
    this.storage = options.storage === undefined ? (() => { try { return localStorage; } catch { return null; } })() : options.storage;
    this.doFetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => new Date());
    this.load();
  }

  get relayReady(): boolean { return this.options.endpoint !== null && (this.options.token === undefined || this.options.token !== null); }
  all(): TransitionPins { return this.pins; }
  /** Active pin for a pair, or null. */
  get(fromSha256: string, toSha256: string): TransitionPin | null { return activePin(this.pins, fromSha256, toSha256); }
  /** The lookup handed to the player. */
  readonly lookup: PinLookup = (from, to) => this.get(from, to);
  get pending(): boolean { return Object.keys(this.pendingPairs).length > 0; }
  get isSaved(): boolean { return !this.pending; }
  get pendingKeys(): string[] { return Object.keys(this.pendingPairs); }
  get activeCount(): number { return Object.values(this.pins).filter(pin => pin.active).length; }

  private changed(): void { try { this.options.onChange?.(); } catch { /* rendering must not break the pins */ } }
  private persist(): void {
    if (!this.storage) return;
    try { this.storage.setItem(TRANSITION_PIN_CACHE_KEY, JSON.stringify({version: CACHE_VERSION, rev: this.rev, pending: this.pendingPairs, pins: this.pins})); }
    catch { /* storage blocked or full: the PC file is still the record */ }
  }
  private load(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(TRANSITION_PIN_CACHE_KEY);
      const cache = raw ? JSON.parse(raw) as Record<string, unknown> : null;
      if (cache && cache.version === CACHE_VERSION) {
        const pins = parseTransitionPins(cache.pins);
        const pending: Record<string, string> = {};
        if (typeof cache.pending === 'object' && cache.pending !== null) {
          for (const [key, at] of Object.entries(cache.pending as Record<string, unknown>)) if (isPinPairKey(key) && Object.hasOwn(pins, key) && typeof at === 'string') pending[key] = at;
        }
        this.pins = pins; this.pendingPairs = pending;
        this.rev = Number.isSafeInteger(cache.rev) ? cache.rev as number : 0;
      }
    } catch { this.pins = {}; this.pendingPairs = {}; this.rev = 0; }
  }

  /** Pins one engine candidate for a pair (throws on a cut, a bad key or a full store, changing nothing). */
  async pin(fromSha256: string, toSha256: string, spec: CandidateSpecLike, sampleRate: number): Promise<PinSaveOutcome> {
    const key = pinPairKey(fromSha256, toSha256);
    const previous = Object.hasOwn(this.pins, key) ? this.pins[key] : undefined;
    return this.commit(key, pinFromCandidate(spec, sampleRate, this.now(), previous));
  }
  /** Unpins a pair (a tombstone); a pair with no active pin is left alone. */
  async unpin(fromSha256: string, toSha256: string): Promise<PinSaveOutcome> {
    const key = pinPairKey(fromSha256, toSha256);
    const have = Object.hasOwn(this.pins, key) ? this.pins[key]! : null;
    if (!have || !have.active) return this.isSaved ? 'saved' : 'queued';
    return this.commit(key, unpinned(have, this.now()));
  }

  private async commit(key: string, pin: TransitionPin): Promise<PinSaveOutcome> {
    const merged = mergeTransitionPins(this.pins, {[key]: pin}); // strict caps; throws before anything changes
    this.pins = merged.pins; this.pendingPairs = {...this.pendingPairs, [key]: pin.updatedAt};
    this.persist(); this.changed();
    if (!this.relayReady) return 'local';
    await this.push();
    return this.isSaved ? 'saved' : 'queued';
  }

  private headers(): Record<string, string> {
    return {'Content-Type': 'application/json', ...(this.options.token ? {'X-Relay-Token': this.options.token} : {})};
  }
  private get init(): RequestInit { return this.options.token ? {mode: 'cors', cache: 'no-store', credentials: 'omit'} : {cache: 'no-store'}; }

  private adopt(remote: TransitionPins, rev: number): void {
    const pins: Record<string, TransitionPin> = {...remote};
    const pending: Record<string, string> = {};
    for (const [key, local] of Object.entries(this.pins)) {
      const theirs = Object.hasOwn(remote, key) ? remote[key] : undefined;
      if (!theirs || timeOf(local.updatedAt) > timeOf(theirs.updatedAt)) {
        pins[key] = local;
        if (Object.hasOwn(this.pendingPairs, key)) pending[key] = local.updatedAt;
      }
    }
    this.pins = pins; this.pendingPairs = pending; this.rev = rev;
    this.persist(); this.changed();
  }
  private async readDoc(response: Response): Promise<{pins: TransitionPins; rev: number} | null> {
    const body = await response.json().catch(() => null) as unknown;
    if (!body) return null;
    try { const doc = parseTransitionPinsDoc(body); return {pins: doc.pins, rev: doc.rev}; } catch { return null; }
  }

  private push(): Promise<void> {
    if (this.busy) return this.busy;
    const run = (async () => {
      try {
        for (let attempt = 0; attempt < 3 && this.pending; attempt++) {
          const sent: Record<string, TransitionPin> = {};
          for (const key of Object.keys(this.pendingPairs)) if (Object.hasOwn(this.pins, key)) sent[key] = this.pins[key]!;
          const response = await this.doFetch(this.options.endpoint!, {...this.init, method: 'POST', headers: this.headers(),
            body: JSON.stringify({version: TRANSITION_PINS_ENVELOPE, pins: sent})});
          if (!response.ok) {
            const code = (await response.json().catch(() => ({})) as {error?: string}).error ?? String(response.status);
            this.lastProblem = response.status === 400 ? `The PC refused the pins (${code}).` : `The PC could not save the pins yet (${code}); they stay local.`;
            break;
          }
          this.lastProblem = '';
          const doc = await this.readDoc(response);
          if (!doc) { this.lastProblem = 'The PC answer was not readable; the pins stay pending.'; break; }
          this.adopt(doc.pins, doc.rev);
        }
      } catch (error) { this.lastProblem = `Cannot reach the relay (${error instanceof Error ? error.message : String(error)}); the pins stay local.`; }
      this.changed();
    })().finally(() => { this.busy = null; });
    this.busy = run;
    return run;
  }

  async sync(): Promise<void> {
    if (!this.relayReady) return;
    if (this.busy) await this.busy;
    try {
      const response = await this.doFetch(this.options.endpoint!, {...this.init, headers: this.options.token ? {'X-Relay-Token': this.options.token} : {}});
      if (!response.ok) { this.lastProblem = `Could not read the PC pins (${response.status}).`; return; }
      const doc = await this.readDoc(response);
      if (!doc) { this.lastProblem = 'The PC pins were not readable.'; return; }
      this.lastProblem = '';
      const before = JSON.stringify([this.pins, this.pendingPairs]);
      this.adopt(doc.pins, doc.rev);
      if (this.pending) await this.push();
      else if (before !== JSON.stringify([this.pins, this.pendingPairs])) this.changed();
    } catch (error) { this.lastProblem = `Cannot reach the relay (${error instanceof Error ? error.message : String(error)}).`; }
  }
  tick(): Promise<void> { return this.sync(); }
}
