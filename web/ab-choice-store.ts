/**
 * Browser-side sender of blind A/B choices (EMF-S23). Each record is POSTed to the relay (`/api/dj/ab`), which appends
 * it to the PC file and rebuilds the learning priors. A record the relay has not confirmed waits in a small localStorage
 * queue and is retried; the relay deduplicates by record id, so a retry never doubles a choice. No UI and no audio.
 */
import {parseAbChoice, type AbChoiceRecord} from './ab-protocol.js';

export const AB_QUEUE_KEY = 'eutonos-music.ab-choices.v1';
const QUEUE_VERSION = 'em.ab-choice-queue.v1';
const MAX_QUEUED = 200;
export type AbSaveOutcome = 'saved' | 'queued' | 'local';
export interface KeyValueStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }
export interface AbChoiceStoreOptions {
  readonly endpoint: string | null;
  readonly token?: string | null;
  readonly storage?: KeyValueStorage | null;
  readonly fetch?: typeof fetch;
  /** Called after the relay accepted a new choice (the priors were rebuilt there). */
  readonly onSaved?: () => void;
}

export class AbChoiceStore {
  private queue: AbChoiceRecord[] = [];
  private busy: Promise<void> | null = null;
  lastProblem = '';
  private readonly storage: KeyValueStorage | null;
  private readonly doFetch: typeof fetch;

  constructor(private readonly options: AbChoiceStoreOptions) {
    this.storage = options.storage === undefined ? (() => { try { return localStorage; } catch { return null; } })() : options.storage;
    this.doFetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.load();
  }
  get relayReady(): boolean { return this.options.endpoint !== null && (this.options.token === undefined || this.options.token !== null); }
  get pending(): number { return this.queue.length; }

  private persist(): void {
    if (!this.storage) return;
    try { this.storage.setItem(AB_QUEUE_KEY, JSON.stringify({version: QUEUE_VERSION, queue: this.queue})); } catch { /* blocked or full */ }
  }
  private load(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(AB_QUEUE_KEY);
      const doc = raw ? JSON.parse(raw) as {version?: unknown; queue?: unknown} : null;
      if (doc && doc.version === QUEUE_VERSION && Array.isArray(doc.queue)) {
        this.queue = doc.queue.flatMap(r => { try { return [parseAbChoice(r)]; } catch { return []; } }).slice(-MAX_QUEUED);
      }
    } catch { this.queue = []; }
  }

  /** Validates and saves one choice (throws on a malformed record, changing nothing). */
  async record(entry: AbChoiceRecord): Promise<AbSaveOutcome> {
    const record = parseAbChoice(entry);
    if (!this.queue.some(r => r.id === record.id)) this.queue = [...this.queue, record].slice(-MAX_QUEUED);
    this.persist();
    if (!this.relayReady) return 'local';
    await this.flush();
    return this.queue.some(r => r.id === record.id) ? 'queued' : 'saved';
  }

  /** Sends queued choices in order; stops at the first refusal or network failure. */
  flush(): Promise<void> {
    if (!this.relayReady) return Promise.resolve();
    if (this.busy) return this.busy;
    const run = (async () => {
      try {
        while (this.queue.length) {
          const next = this.queue[0]!;
          const response = await this.doFetch(this.options.endpoint!, {...(this.options.token ? {mode: 'cors', credentials: 'omit'} : {}), cache: 'no-store', method: 'POST',
            headers: {'Content-Type': 'application/json', ...(this.options.token ? {'X-Relay-Token': this.options.token} : {})}, body: JSON.stringify(next)});
          if (response.status === 400) {
            // A record the PC refuses will never be accepted: drop it so the rest can go.
            const code = (await response.json().catch(() => ({})) as {error?: string}).error ?? '400';
            this.lastProblem = `The PC refused an A/B choice (${code}); it was dropped.`;
            this.queue = this.queue.slice(1); this.persist();
            continue;
          }
          if (!response.ok) { this.lastProblem = `The PC could not save the A/B choice yet (${response.status}); it stays queued.`; break; }
          this.lastProblem = '';
          this.queue = this.queue.slice(1); this.persist();
          try { this.options.onSaved?.(); } catch { /* rendering must not break saving */ }
        }
      } catch (error) { this.lastProblem = `Cannot reach the relay (${error instanceof Error ? error.message : String(error)}); the A/B choice stays queued.`; }
    })().finally(() => { this.busy = null; });
    this.busy = run;
    return run;
  }
  tick(): Promise<void> { return this.flush(); }
}
