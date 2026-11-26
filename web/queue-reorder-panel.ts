/**
 * EMF-S23 queue reorder suggestion panel (DOM only; the maths is web/queue-reorder.ts).
 *
 * "Suggest order" analyses the playing song and the queued songs (one at a time, keeping only their small dossiers and
 * grids), scores every pair with the engine's read-only `scorePair` hook and shows the best order with before/after
 * modelled totals. Nothing changes until the owner presses Apply, which sends ordinary manual `reorderQueue` commands
 * through the page's DJ request path. Apply is refused while Hold is on or when the queue changed since the suggestion.
 * The playing song never moves; an armed or prepared next song stays first. A higher total is not a listening result.
 */
import type {LoadedBrowserPack} from '../src/browser-pack.js';
import {decodeRecording} from '../src/browser-pack.js';
import type {MixAnalysisCache, MixPreparationRuntime, SetBarGrid} from '../src/mix-transition.js';
import {auditionEarliestFrame, auditionSide} from './engine-audition.js';
import {scorePair} from './engine-hooks.js';
import type {SongDossier} from './song-dossier.js';
import type {TransitionSettings} from './dj-settings.js';
import {reorderSteps, suggestReorder, type QueueEntryLike, type ReorderStep, type ReorderSuggestion} from './queue-reorder.js';

export interface QueueReorderState {
  readonly queue: readonly QueueEntryLike[];
  readonly playingId: string | null;
  /** Next armed, or a handover being prepared or scheduled. */
  readonly headFixed: boolean;
  readonly hold: boolean;
}
export interface QueueReorderPanelDeps {
  readonly host: HTMLElement;
  readonly loaded: () => LoadedBrowserPack | null;
  readonly cache: MixAnalysisCache;
  readonly runtime: MixPreparationRuntime;
  /** Sample rate the analyses are made at (the live player's, so the shared cache is reused). */
  readonly sampleRate: () => number;
  readonly booth: () => TransitionSettings | null;
  readonly state: () => QueueReorderState;
  /** Sends the moves in order through the manual DJ path; resolves to a plain outcome line. */
  readonly apply: (steps: readonly ReorderStep[], expected: readonly string[]) => Promise<string>;
  readonly titleOf: (id: string) => string;
}
interface Side { readonly dossier: SongDossier; readonly grid: SetBarGrid; readonly frames: number }

type El<K extends keyof HTMLElementTagNameMap> = HTMLElementTagNameMap[K];
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<El<K>> = {}, ...children: (Node | string)[]): El<K> {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
const text = (error: unknown): string => error instanceof Error ? error.message : String(error);
const queueKey = (queue: readonly QueueEntryLike[]): string => queue.map(e => `${e.commandId}:${e.trackId}`).join('|');

export class QueueReorderPanel {
  private readonly status = el('p', {id: 'reorder-status', className: 'dim'});
  private readonly list = el('ol', {id: 'reorder-list', className: 'reorder-list'});
  private readonly totals = el('p', {id: 'reorder-totals', className: 'reorder-totals'});
  private readonly applyButton = el('button', {id: 'reorder-apply', className: 'chip', type: 'button', textContent: 'Apply this order', disabled: true});
  private readonly suggestButton = el('button', {id: 'reorder-suggest', className: 'chip', type: 'button', textContent: 'Suggest order'});
  private sides = new Map<string, Promise<Side>>();
  private suggestion: {readonly result: ReorderSuggestion; readonly key: string; readonly titles: Map<string, string>} | null = null;
  private epoch = 0;
  private busy = false;

  constructor(private readonly deps: QueueReorderPanelDeps) {
    this.suggestButton.addEventListener('click', () => { void this.suggest(); });
    this.applyButton.addEventListener('click', () => { void this.applyNow(); });
    this.status.setAttribute('role', 'status');
    deps.host.replaceChildren(el('div', {className: 'reorder-actions'}, this.suggestButton, this.applyButton), this.status, this.totals, this.list);
    this.say('Suggests a queue order with smoother modelled handovers. Nothing changes until you press Apply.');
  }

  private say(message: string): void { this.status.textContent = message; }

  private side(loaded: LoadedBrowserPack, id: string, rate: number): Promise<Side> {
    const key = `${id}@${rate}`;
    let task = this.sides.get(key);
    if (!task) {
      task = (async () => {
        const asset = loaded.pack.assets.find(a => a.id === id && a.source_kind === 'recording');
        if (!asset) throw new Error('A queued song is not in the loaded set.');
        // Decoded audio is dropped right after analysis; only the dossier and grid are kept.
        const context = new OfflineAudioContext(1, 1, rate);
        const recording = await decodeRecording(loaded, context, asset);
        const analysis = await this.deps.cache.analyzeSong(recording, this.deps.runtime);
        if (!analysis.ok) throw new Error(`Song analysis failed: ${analysis.reason}`);
        return {...auditionSide({asset, analysis: analysis.analysis}, rate), frames: recording.buffer.length};
      })();
      task.catch(() => { this.sides.delete(key); });
      this.sides.set(key, task);
      while (this.sides.size > 64) this.sides.delete(this.sides.keys().next().value!);
    }
    return task;
  }

  /** Computes a suggestion for the current queue. Read only. */
  async suggest(): Promise<void> {
    const epoch = ++this.epoch;
    this.suggestion = null; this.render();
    const loaded = this.deps.loaded();
    if (!loaded) { this.say('The set is still loading.'); return; }
    const state = this.deps.state(), key = queueKey(state.queue);
    if (state.queue.length < 2) { this.say('Queue at least two songs to get a suggestion.'); return; }
    const rate = this.deps.sampleRate(), settings = this.deps.booth();
    const ids = [...new Set([...(state.playingId ? [state.playingId] : []), ...state.queue.map(e => e.trackId)])];
    this.say(`Analysing ${ids.length} songs…`);
    this.busy = true; this.render();
    try {
      const sides = new Map<string, Side>();
      for (const id of ids) {
        sides.set(id, await this.side(loaded, id, rate));
        if (epoch !== this.epoch) return;
      }
      const score = (from: string, to: string): number | null => {
        const a = sides.get(from), b = sides.get(to);
        if (!a || !b || from === to) return null;
        const best = scorePair({from: a, to: b, sampleRate: rate, earliestFrame: auditionEarliestFrame(a.grid, a.frames),
          ...(settings && (settings.allowedRecipeKeys || settings.maxStretch !== undefined) ? {settings: {
            ...(settings.allowedRecipeKeys ? {allowedRecipeKeys: settings.allowedRecipeKeys} : {}),
            ...(settings.maxStretch !== undefined ? {maxStretch: settings.maxStretch} : {})}} : {})}).scored[0];
        return best ? best.model.score : null;
      };
      const result = suggestReorder({queue: state.queue, playingId: state.playingId, headFixed: state.headFixed, score});
      if (epoch !== this.epoch) return;
      const titles = new Map(state.queue.map(e => [e.commandId, this.deps.titleOf(e.trackId)]));
      this.suggestion = {result, key, titles};
      this.say(result.reason + (result.unscored.length ? ` ${result.unscored.length} pair${result.unscored.length === 1 ? '' : 's'} had no candidate and counted 0.` : ''));
    } catch (error) {
      if (epoch === this.epoch) this.say(`No suggestion: ${text(error)}`);
    } finally {
      if (epoch === this.epoch) { this.busy = false; this.render(); }
    }
  }

  /** Re-evaluates the Apply button (call on every page render). */
  render(): void {
    const s = this.suggestion, state = this.deps.state();
    this.suggestButton.disabled = this.busy;
    if (!s) { this.applyButton.disabled = true; this.totals.textContent = ''; this.list.replaceChildren(); return; }
    const stale = queueKey(state.queue) !== s.key;
    this.applyButton.disabled = this.busy || !s.result.changed || stale || state.hold;
    this.applyButton.title = state.hold ? 'Hold is on: the queue stays as it is.' : stale ? 'The queue changed; suggest again.' : '';
    this.totals.textContent = `Modelled total: now ${s.result.before.toFixed(3)}, suggested ${s.result.after.toFixed(3)}`
      + ` (${s.result.method}${s.result.movable ? `, ${s.result.movable} movable` : ''})${state.hold ? ' · Hold is on: Apply is off.' : stale ? ' · The queue changed: suggest again.' : ''}`;
    const fixed = s.result.current.length - s.result.movable;
    this.list.replaceChildren(...s.result.suggested.map((id, i) => {
      const moved = s.result.current[i] !== id;
      return el('li', {className: moved ? 'reorder-moved' : ''}, `${s.titles.get(id) ?? id}${i < fixed ? ' (stays next)' : moved ? ' (moved)' : ''}`);
    }));
  }

  private async applyNow(): Promise<void> {
    const s = this.suggestion, state = this.deps.state();
    if (!s || !s.result.changed) return;
    if (state.hold) { this.say('Hold is on: the queue stays as it is.'); this.render(); return; }
    if (queueKey(state.queue) !== s.key) { this.say('The queue changed since the suggestion; suggest again.'); this.render(); return; }
    let steps: ReorderStep[];
    try { steps = reorderSteps(state.queue.map(e => e.commandId), s.result.suggested); } catch (error) { this.say(text(error)); return; }
    if (state.headFixed && steps.some(step => step.toIndex === 0)) { this.say('The next song is armed; it never moves.'); return; }
    this.busy = true; this.render();
    try {
      const outcome = await this.deps.apply(steps, s.result.suggested);
      this.say(outcome);
    } catch (error) { this.say(`Not applied: ${text(error)}`); }
    finally { this.busy = false; this.suggestion = null; this.render(); }
  }
}
