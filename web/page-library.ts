/** S11 page integration. Persistence is observational and never owns audio or a deadline. */
import {MusicLibrary, type LibraryPlaybackObservation, type MusicLibrarySnapshot, type LibraryPreferences,
  type RecordingReference} from '../src/library.js';
import {IndexedDbLibraryStorage} from '../src/library-indexeddb.js';
import {digestJson, LibraryError} from '../src/library-codec.js';
import {captureRecipeReplay, type RecipeReplay} from '../src/recipe-library.js';
import type {AudioPack} from '../src/pack-types.js';
import type {PlayerSnapshot} from '../src/player.js';
import type {ProceduralPlan} from '../src/phrase-plan.js';

export class PageLibrary {
  private opened: Promise<MusicLibrary> | null = null;
  constructor(private readonly open: () => Promise<MusicLibrary> =
    async () => new MusicLibrary(await IndexedDbLibraryStorage.open())) {}
  library(): Promise<MusicLibrary> {
    return this.opened ??= this.open().catch(error => { this.opened = null; throw error; });
  }
  async update(write: (library: MusicLibrary, current: MusicLibrarySnapshot) => Promise<MusicLibrarySnapshot>) {
    const library = await this.library();
    for (let attempt = 0; ; attempt++) {
      try { return await write(library, await library.read()); }
      catch (error) {
        if (!(error instanceof LibraryError) || error.code !== 'conflict' || attempt === 2) throw error;
      }
    }
  }
  preferences(value: LibraryPreferences): Promise<MusicLibrarySnapshot> {
    return this.update((lib, current) => lib.setPreferences(value, current.revision));
  }
  async save(pack: AudioPack, plan: ProceduralPlan): Promise<MusicLibrarySnapshot> {
    const replay = await captureRecipeReplay(pack,
      {recipe: plan.recipe, seed: plan.seed, state: plan.state, allowFixtures: true});
    const id = ('saved-' + (await digestJson(replay))).slice(0, 80);
    return this.update(async (lib, current) => {
      const registered = await lib.registerPack(pack, current.revision);
      return lib.saveVibe({id, label: 'Seed ' + plan.seed + ' · ' + plan.state + ' · ' + plan.recipe.id,
        replay}, registered.revision);
    });
  }
}

interface ObservedVoice {
  readonly playbackId: string;
  readonly pack: AudioPack;
  readonly reference: () => Promise<{replay: RecipeReplay} | {recording: RecordingReference}>;
  readonly generation: number;
  endFrame: number;
  lastFrame: number;
}
export type HistorySnapshot = Pick<PlayerSnapshot,
  'state' | 'voices' | 'currentFrame' | 'contextState' | 'engineGeneration' | 'handoff'>;

/** Samples actual renderer state; loading/prepared/scheduled requests never create starts.
 * Pause retains a play. A missing voice, stop, disposal or generation change closes it.
 * Browser unload/crash is best-effort: an unobserved terminal event is never invented. */
export class PlaybackHistory {
  private active = new Map<string, ObservedVoice>();
  private pending = 0;
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly session: PageLibrary,
    private readonly onError: (error: unknown) => void = () => {},
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly id: () => string = () => crypto.randomUUID()) {}

  observe(pack: AudioPack | null, snapshot: HistorySnapshot | null,
    plans: readonly ProceduralPlan[] = []): void {
    if (!pack || !snapshot) { this.finish(); return; }
    const keys = new Set<string>();
    for (const voice of snapshot.voices) {
      const key = snapshot.engineGeneration + '/' + voice.source.id + '@' +
        voice.source.revision + '/' + voice.start.frame;
      const existing = this.active.get(key);
      if (existing) {
        existing.endFrame = voice.endFrame;
        existing.lastFrame = snapshot.currentFrame;
      }
      if (snapshot.currentFrame < voice.endFrame &&
        snapshot.state !== 'idle' && snapshot.state !== 'closed' && snapshot.state !== 'ended') keys.add(key);
      if (existing || snapshot.state !== 'playing' || snapshot.contextState !== 'running' ||
        snapshot.currentFrame < voice.start.frame || snapshot.currentFrame >= voice.endFrame) continue;
      const asset = pack.assets.find(item => item.source_kind === 'recording' &&
        item.id === voice.source.id && item.revision === voice.source.revision);
      const plan = plans.find(item => item.recipe.id === voice.source.id && item.recipe.revision === voice.source.revision);
      const bridge = snapshot.handoff?.bridge;
      const recipe = pack.recipes.find(item => item.id === voice.source.id && item.revision === voice.source.revision);
      if (!asset && !plan && !(bridge && recipe)) continue;
      let cached: Promise<{replay: RecipeReplay} | {recording: RecordingReference}> | null = null;
      const reference = () => cached ??= asset
        ? digestJson(pack).then(pack_sha256 => ({recording: {
            pack: {id: pack.id, revision: pack.revision}, pack_sha256,
            asset: {id: asset.id, revision: asset.revision}, asset_sha256: asset.file.sha256}}))
        : captureRecipeReplay(pack, {recipe: plan?.recipe ?? voice.source,
            seed: plan?.seed ?? bridge!.seed, state: plan?.state ?? bridge!.state,
            allowFixtures: true}).then(replay => ({replay}));
      const observed: ObservedVoice = {playbackId: 'play-' + this.id(), pack, reference,
        generation: snapshot.engineGeneration, endFrame: voice.endFrame, lastFrame: snapshot.currentFrame};
      this.active.set(key, observed);
      this.enqueue(observed, 'started', snapshot.currentFrame);
    }
    for (const [key, voice] of this.active) {
      if (keys.has(key)) continue;
      const sameGeneration = voice.generation === snapshot.engineGeneration;
      const frame = sameGeneration ? snapshot.currentFrame : voice.lastFrame;
      this.enqueue(voice, sameGeneration && frame >= voice.endFrame ? 'ended' : 'stopped', frame);
      this.active.delete(key);
    }
  }
  finish(): void {
    for (const voice of this.active.values()) this.enqueue(voice, 'stopped', voice.lastFrame);
    this.active.clear();
  }
  flush(): Promise<void> { return this.tail; }
  private enqueue(voice: ObservedVoice, kind: LibraryPlaybackObservation['kind'], frame: number): void {
    if (this.pending >= 64) { this.onError(new Error('Playback history is busy; this observation was not saved.')); return; }
    const common = {id: 'event-' + this.id(), playback_id: voice.playbackId, observed_at: this.now(),
      kind, engine_generation: voice.generation, at_frame: frame};
    this.pending++;
    this.tail = this.tail.then(async () => {
      const event = {...common, ...await voice.reference()} as LibraryPlaybackObservation;
      await this.session.update(async (lib, current) => {
        const registered = await lib.registerPack(voice.pack, current.revision);
        return lib.recordObservation(event, registered.revision);
      });
    }).catch(error => { this.onError(error); }).finally(() => { this.pending--; });
  }
}

/** Initial preference reads cannot overwrite a newer local gesture or start audio. */
export async function restorePagePreferences(session: PageLibrary, untouched: () => boolean,
  apply: (value: LibraryPreferences) => void, onError: (error: unknown) => void): Promise<void> {
  try {
    const snapshot = await (await session.library()).read();
    // An absent store has no owner-selected preferences; preserve the page's own defaults.
    if (snapshot.revision > 0 && untouched()) apply(snapshot.preferences);
  } catch (error) { onError(error); }
}

export function observationLabel(event: LibraryPlaybackObservation, snapshot: MusicLibrarySnapshot): string {
  if ('replay' in event) return 'Seed ' + event.replay.seed + ' · ' + event.replay.recipe.id;
  const ref = event.recording;
  return snapshot.catalogue.find(entry => entry.sha256 === ref.pack_sha256)?.pack.assets
    .find(asset => asset.id === ref.asset.id && asset.revision === ref.asset.revision)?.title ?? ref.asset.id;
}

export interface LibraryPanelOptions {
  readonly pack: () => AudioPack | null;
  readonly plan?: () => ProceduralPlan | null;
  readonly selectionToken?: () => number;
  readonly restore?: (plan: ProceduralPlan, preferences: LibraryPreferences) => void;
}
/** Optional storage failures stay inside this panel and cannot disable transport. */
export function mountLibraryPanel(host: HTMLElement, session: PageLibrary, options: LibraryPanelOptions): {
  refresh(): Promise<void>; error(error: unknown): void;
} {
  const section = document.createElement('section'); section.className = 'card player-panel library-history';
  const heading = document.createElement('h3'); heading.textContent = options.restore ? 'Saved patterns and recent playback' : 'Recent playback';
  const hint = document.createElement('p');
  hint.textContent = 'Recent playback on this browser. Saved patterns open without starting playback.';
  const controls = document.createElement('div'); controls.className = 'transport';
  const refresh = document.createElement('button'); refresh.type = 'button'; refresh.textContent = 'Refresh library';
  const saved = document.createElement('ul'); saved.className = 'list'; saved.dataset.libraryVibes = '';
  const history = document.createElement('ol'); history.className = 'list'; history.dataset.libraryHistory = '';
  const status = document.createElement('p'); status.className = 'error-message'; status.setAttribute('role', 'status');
  const report = (error: unknown) => { status.textContent = error instanceof Error ? error.message : String(error); };
  const update = async () => {
    try {
      const snapshot = await (await session.library()).read();
      saved.replaceChildren(); history.replaceChildren(); status.textContent = '';
      if (options.restore) {
        for (const vibe of snapshot.vibes) {
          const row = document.createElement('li'), label = document.createElement('span');
          label.textContent = vibe.label;
          const open = document.createElement('button'); open.type = 'button'; open.textContent = 'Open stopped';
          const pack = options.pack();
          open.disabled = !pack || vibe.replay.pack.id !== pack.id || vibe.replay.pack.revision !== pack.revision;
          open.addEventListener('click', () => { void (async () => {
            try {
              const currentPack = options.pack(), token = options.selectionToken?.();
              if (!currentPack) return;
              const library = await session.library(), restored = await library.restore(vibe.id);
              const plan = await library.resolveVibe(vibe.id, currentPack, {allowFixtures: true});
              if (options.pack() !== currentPack || options.selectionToken?.() !== token)
                throw new Error('Playback or the selection changed; open the pattern again.');
              options.restore!(plan, restored.preferences);
              status.textContent = 'Opened stopped. Press Play when ready.';
            } catch (error) { report(error); }
          })(); });
          row.append(label, open); saved.append(row);
        }
      }
      for (const event of snapshot.history.slice(-12).reverse()) {
        const row = document.createElement('li');
        row.textContent = observationLabel(event, snapshot) + ' · ' + event.kind +
          ' · ' + new Date(event.observed_at).toLocaleTimeString();
        history.append(row);
      }
      if (!snapshot.history.length) { const empty = document.createElement('li'); empty.textContent = 'No renderer observations saved yet.'; history.append(empty); }
      if (snapshot.dropped_history) {
        const dropped = document.createElement('li'); dropped.textContent = snapshot.dropped_history + ' older observations were removed by the history limit.';
        history.append(dropped);
      }
    } catch (error) { report(error); }
  };
  refresh.addEventListener('click', () => { void update(); }); controls.append(refresh);
  if (options.plan) {
    const save = document.createElement('button'); save.type = 'button'; save.textContent = 'Save selected pattern';
    save.addEventListener('click', () => { void (async () => {
      try {
        const pack = options.pack(), plan = options.plan!();
        if (!pack || !plan) throw new Error('Choose a valid pattern before saving.');
        await session.save(pack, plan); await update();
      } catch (error) { report(error); }
    })(); });
    controls.append(save);
  }
  section.append(heading, hint, controls, saved, history, status); host.append(section);
  return {refresh: update, error: report};
}
