/**
 * Browser-side holder of the hot cues (S22 increment 2a). localStorage is a per-browser cache; the PC file (written only by
 * the phone relay) is the record whenever the relay is reachable. Merge is per song and newest `updatedAt` wins, both here
 * and on the relay: an edit the relay has not confirmed is "pending" and is pushed only while it is newer than the PC copy
 * of that song, so an older pending edit can never overwrite a newer PC record (it is dropped and the PC copy adopted).
 * Edits apply locally and synchronously. No UI and no audio here.
 */
import {
  HOT_CUES_ENVELOPE, HOT_CUE_LIMITS, isAudioSha256, parseHotCueSongs, parseHotCuesDoc, timeOf,
  withCueSlot, withGridOffset, withoutCueSlot, type CueEdit, type HotCueSongs, type SongCues,
} from './hot-cues.js';

export const HOT_CUE_CACHE_KEY = 'eutonos-music.hot-cues.v1';
const CACHE_VERSION = 'em.hot-cues-cache.v1';
export type CueSaveOutcome = 'saved' | 'queued' | 'local';
export interface KeyValueStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }
export interface HotCueStoreOptions {
  /** Full URL of the cues endpoint (`<relay>/api/dj/cues`); null = browser only. */
  readonly endpoint: string | null;
  /** Relay token for the DJ endpoint. */
  readonly token?: string | null;
  readonly storage?: KeyValueStorage | null;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  readonly onChange?: () => void;
}

export class HotCueStore {
  private songs: Record<string, SongCues> = {};
  /** Songs changed here and not yet confirmed by the PC file, with the `updatedAt` that was changed. */
  private pendingSongs: Record<string, string> = {};
  private rev = 0;
  private busy: Promise<void> | null = null;
  lastProblem = '';
  private readonly storage: KeyValueStorage | null;
  private readonly doFetch: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: HotCueStoreOptions) {
    this.storage = options.storage === undefined ? (() => { try { return localStorage; } catch { return null; } })() : options.storage;
    this.doFetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => new Date());
    this.load();
  }

  get relayReady(): boolean { return this.options.endpoint !== null && (this.options.token === undefined || this.options.token !== null); }
  all(): HotCueSongs { return this.songs; }
  get(sha256: string): SongCues | undefined { return Object.hasOwn(this.songs, sha256) ? this.songs[sha256] : undefined; }
  get pending(): boolean { return Object.keys(this.pendingSongs).length > 0; }
  get isSaved(): boolean { return !this.pending; }
  /** Pending song keys (for tests and status text). */
  get pendingKeys(): string[] { return Object.keys(this.pendingSongs); }

  private changed(): void { try { this.options.onChange?.(); } catch { /* rendering must not break the cues */ } }
  private persist(): void {
    if (!this.storage) return;
    try { this.storage.setItem(HOT_CUE_CACHE_KEY, JSON.stringify({version: CACHE_VERSION, rev: this.rev, pending: this.pendingSongs, songs: this.songs})); }
    catch { /* storage blocked or full: the PC file is still the record */ }
  }
  private load(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(HOT_CUE_CACHE_KEY);
      const cache = raw ? JSON.parse(raw) as Record<string, unknown> : null;
      if (cache && cache.version === CACHE_VERSION) {
        const songs = parseHotCueSongs(cache.songs);
        const pending: Record<string, string> = {};
        if (typeof cache.pending === 'object' && cache.pending !== null) {
          for (const [sha, at] of Object.entries(cache.pending as Record<string, unknown>)) if (isAudioSha256(sha) && Object.hasOwn(songs, sha) && typeof at === 'string') pending[sha] = at;
        }
        this.songs = {...songs}; this.pendingSongs = pending;
        this.rev = Number.isSafeInteger(cache.rev) ? cache.rev as number : 0;
      }
    } catch { this.songs = {}; this.pendingSongs = {}; this.rev = 0; }
  }

  /** Sets one cue slot (throws on a bad value or a full store, changing nothing), then tries to save it on the PC. */
  setCue(sha256: string, slot: number, edit: CueEdit): Promise<CueSaveOutcome> {
    return this.commit(sha256, song => withCueSlot(song, slot, edit, this.now()));
  }
  clearCue(sha256: string, slot: number): Promise<CueSaveOutcome> {
    return this.commit(sha256, song => withoutCueSlot(song, slot, this.now()));
  }
  setGridOffset(sha256: string, frames: number): Promise<CueSaveOutcome> {
    return this.commit(sha256, song => withGridOffset(song, frames, this.now()));
  }

  private async commit(sha256: string, edit: (song: SongCues | undefined) => SongCues): Promise<CueSaveOutcome> {
    if (!isAudioSha256(sha256)) throw new Error('A cue needs the audio SHA-256 of the song.');
    const next = edit(this.get(sha256));
    if (!this.get(sha256) && Object.keys(this.songs).length >= HOT_CUE_LIMITS.songs) throw new Error(`At most ${HOT_CUE_LIMITS.songs} songs can hold cues.`);
    const songs = {...this.songs, [sha256]: next};
    parseHotCueSongs(songs); // strict re-check, including the size cap, before anything changes
    this.songs = songs; this.pendingSongs = {...this.pendingSongs, [sha256]: next.updatedAt};
    this.persist(); this.changed();
    if (!this.relayReady) return 'local';
    await this.push();
    return this.isSaved ? 'saved' : 'queued';
  }

  private headers(): Record<string, string> {
    return {'Content-Type': 'application/json', ...(this.options.token ? {'X-Relay-Token': this.options.token} : {})};
  }
  private get init(): RequestInit { return this.options.token ? {mode: 'cors', cache: 'no-store', credentials: 'omit'} : {cache: 'no-store'}; }

  /**
   * Folds a PC doc into the local songs, per song newest wins (a tie keeps the PC copy, which is the record). A pending
   * song stays pending only if the local copy is strictly newer than the PC copy; otherwise it is confirmed or superseded.
   */
  private adopt(remote: HotCueSongs, rev: number): void {
    const songs: Record<string, SongCues> = {...remote};
    const pending: Record<string, string> = {};
    for (const [sha, local] of Object.entries(this.songs)) {
      const theirs = Object.hasOwn(remote, sha) ? remote[sha] : undefined;
      if (!theirs || timeOf(local.updatedAt) > timeOf(theirs.updatedAt)) {
        songs[sha] = local;
        if (Object.hasOwn(this.pendingSongs, sha)) pending[sha] = local.updatedAt;
      }
    }
    this.songs = songs; this.pendingSongs = pending; this.rev = rev;
    this.persist(); this.changed();
  }
  private async readDoc(response: Response): Promise<{songs: HotCueSongs; rev: number} | null> {
    const body = await response.json().catch(() => null) as unknown;
    if (!body) return null;
    try { const doc = parseHotCuesDoc(body); return {songs: doc.songs, rev: doc.rev}; } catch { return null; }
  }

  /** Pushes only the pending songs, and the relay merges per song itself; the answer is folded in. */
  private push(): Promise<void> {
    if (this.busy) return this.busy;
    const run = (async () => {
      try {
        for (let attempt = 0; attempt < 3 && this.pending; attempt++) {
          const sent: Record<string, SongCues> = {};
          for (const sha of Object.keys(this.pendingSongs)) { const song = this.get(sha); if (song) sent[sha] = song; }
          const response = await this.doFetch(this.options.endpoint!, {...this.init, method: 'POST', headers: this.headers(),
            body: JSON.stringify({version: HOT_CUES_ENVELOPE, songs: sent})});
          if (!response.ok) {
            const code = (await response.json().catch(() => ({})) as {error?: string}).error ?? String(response.status);
            this.lastProblem = response.status === 400 ? `The PC refused the cues (${code}).` : `The PC could not save the cues yet (${code}); they stay local.`;
            break;
          }
          this.lastProblem = '';
          const doc = await this.readDoc(response);
          if (!doc) { this.lastProblem = 'The PC answer was not readable; the cues stay pending.'; break; }
          this.adopt(doc.songs, doc.rev); // a song edited again during the push stays pending (its local copy is newer) and goes round again
        }
      } catch (error) { this.lastProblem = `Cannot reach the relay (${error instanceof Error ? error.message : String(error)}); the cues stay local.`; }
      this.changed();
    })().finally(() => { this.busy = null; });
    this.busy = run;
    return run;
  }

  /** Reads the PC file: adopts newer PC songs, drops pending edits the PC has already superseded, pushes the rest. */
  async sync(): Promise<void> {
    if (!this.relayReady) return;
    if (this.busy) await this.busy;
    try {
      const response = await this.doFetch(this.options.endpoint!, {...this.init, headers: this.options.token ? {'X-Relay-Token': this.options.token} : {}});
      if (!response.ok) { this.lastProblem = `Could not read the PC cues (${response.status}).`; return; }
      const doc = await this.readDoc(response);
      if (!doc) { this.lastProblem = 'The PC cues were not readable.'; return; }
      this.lastProblem = '';
      const before = JSON.stringify([this.songs, this.pendingSongs]);
      this.adopt(doc.songs, doc.rev);
      if (this.pending) await this.push();
      else if (before !== JSON.stringify([this.songs, this.pendingSongs])) this.changed();
    } catch (error) { this.lastProblem = `Cannot reach the relay (${error instanceof Error ? error.message : String(error)}).`; }
  }

  /** Call every few seconds: retries an unsaved change and picks up a change made elsewhere. */
  tick(): Promise<void> { return this.sync(); }
}
