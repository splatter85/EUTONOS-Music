/**
 * Browser-side reader for the learner's prior snapshot (`em.transition-prior.v1`, engine increment 6). The PC file
 * `local/transition-priors/priors.json` is the only source: the relay rebuilds it after each rating and serves it read-only
 * at `/api/dj/priors`. Nothing is cached in the browser, so a deleted snapshot (or no relay) means the defaults. A damaged
 * or unexpected snapshot is refused (the last good one, or the defaults, stay in use). Pure fetch, no DOM.
 */
import {defaultPriorSnapshot, parsePriorSnapshot, type PriorSnapshot} from './engine-learning.js';

export interface PriorsStoreOptions {
  /** Relay `/api/dj/priors` URL and per-run token; either null means "no relay": defaults only. */
  readonly endpoint: string | null;
  readonly token: string | null;
  readonly fetch?: typeof fetch;
  readonly onChange?: (snapshot: PriorSnapshot) => void;
}
export class PriorsStore {
  private current: PriorSnapshot = defaultPriorSnapshot();
  /** True when the snapshot came from the PC file (false = defaults). */
  fromFile = false;
  /** The last problem reading the snapshot, for the UI; empty when fine. */
  lastProblem = '';
  private readonly doFetch: typeof fetch;
  constructor(private readonly options: PriorsStoreOptions) {
    this.doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  }
  get(): PriorSnapshot { return this.current; }
  private set(snapshot: PriorSnapshot, fromFile: boolean): void {
    const changed = snapshot.hash !== this.current.hash;
    this.current = snapshot; this.fromFile = fromFile;
    if (changed) { try { this.options.onChange?.(snapshot); } catch { /* rendering must not break learning */ } }
  }
  /** Reads the snapshot once. An explicit "no snapshot" returns the defaults; a failed read keeps what is in use. */
  async refresh(): Promise<PriorSnapshot> {
    if (!this.options.endpoint || !this.options.token) { this.set(defaultPriorSnapshot(), false); return this.current; }
    try {
      const response = await this.doFetch(this.options.endpoint, {headers: {'X-Relay-Token': this.options.token}, cache: 'no-store'});
      if (!response.ok) throw new Error(`relay answered ${response.status}`);
      const body = await response.json() as {version?: unknown; snapshot?: unknown; problem?: unknown};
      if (body.version !== 'em.transition-prior-response.v1') throw new Error('unexpected reply');
      if (body.snapshot === null || body.snapshot === undefined) {
        this.lastProblem = typeof body.problem === 'string' ? `Prior snapshot not usable (${body.problem.slice(0, 40)}); defaults in use.` : '';
        this.set(defaultPriorSnapshot(), false);
      } else { this.set(parsePriorSnapshot(body.snapshot), true); this.lastProblem = ''; }
    } catch (error) {
      // A transient relay failure keeps the last snapshot read from the PC file; only an explicit "none" means defaults.
      this.lastProblem = `Prior snapshot not refreshed (${error instanceof Error ? error.message.slice(0, 80) : 'error'}); ${this.fromFile ? 'the last one read is kept' : 'defaults in use'}.`;
    }
    return this.current;
  }
}
