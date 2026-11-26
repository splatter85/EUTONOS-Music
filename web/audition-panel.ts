/**
 * Transition engine increment 8: the Studio audition panel (DOM only; the engine is web/engine-audition.ts).
 *
 * Pick two songs (or take the current deck pair: the playing song and the queue head), list the engine's ranked
 * candidates, check one (planner + render + the same pre-check the live DJ uses), play the evaluator's offline clip in a
 * separate preview context, and rate it through the same feedback store as live handovers.
 *
 * Owner rules kept here:
 * - The live queue, the live plan, the pair search and the live master/stream tap are never touched.
 * - One audible owner: checking and playing are refused while the set player is loading, scheduled, playing or paused,
 *   with a message saying so (rendering runs on this page's main thread and the output has one owner). Listing is
 *   always allowed. Starting anything else (DJ, sampler, take preview) stops the audition.
 * - Only a PASS or WARN candidate can be played. Listening is not tested.
 */
import type {LoadedBrowserPack} from '../src/browser-pack.js';
import {decodeRecording} from '../src/browser-pack.js';
import type {MixAnalysisCache, MixPreparationRuntime} from '../src/mix-transition.js';
import type {AudioAsset} from '../src/pack-types.js';
import {AuditionPreview, auditionCandidate, listAuditionCandidates, makeAuditionPair, renderAuditionClip, type AuditionCandidate,
  type AuditionClip, type AuditionList, type AuditionPair, type AuditionResult, type AuditionSong} from './engine-audition.js';
import type {PriorSnapshot} from './engine-learning.js';
import {FEEDBACK_RATING_LABELS, FEEDBACK_RATINGS, type FeedbackRating} from './feedback-vocabulary.js';
import type {PrecheckRuntime} from './mix-precheck-data.js';
import {makeTransitionFeedback, type TransitionFeedback} from './transition-feedback.js';
import type {SettingsStamp, TransitionSettings} from './dj-settings.js';

export interface AuditionPanelDeps {
  readonly host: HTMLElement;
  readonly loaded: () => LoadedBrowserPack | null;
  readonly cache: MixAnalysisCache;
  readonly runtime: MixPreparationRuntime;
  readonly precheck: PrecheckRuntime;
  /** True while the set player owns the output (loading, scheduled, playing or paused). */
  readonly liveBusy: () => boolean;
  /** Playing song and queue head of the live set (read only), or nulls. */
  readonly currentPair: () => {readonly from: string | null; readonly to: string | null};
  /** Current booth settings (planner slice and stamp), or null before the settings store exists. */
  readonly booth: () => {readonly settings: TransitionSettings; readonly stamp: SettingsStamp} | null;
  readonly priors: () => PriorSnapshot | null;
  /** Stops other sounding sources and takes the single-owner lock; rejects when another tab plays. */
  readonly claimOutput: () => Promise<void>;
  /** Called when the audition stops sounding, so the page can release the lock if nothing else plays. */
  readonly outputReleased: () => void;
  /** Saves a rating through the feedback store and refreshes the learning priors; resolves to a plain outcome line. */
  readonly rate: (entry: TransitionFeedback) => Promise<string>;
  readonly volume: () => number;
  readonly titleOf: (id: string) => string;
}

type El<K extends keyof HTMLElementTagNameMap> = HTMLElementTagNameMap[K];
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<El<K>> = {}, ...children: (Node | string)[]): El<K> {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
const text = (error: unknown): string => error instanceof Error ? error.message : String(error);

export class AuditionPanel {
  private readonly fromSelect = el('select', {id: 'audition-from', className: 'audition-select'});
  private readonly toSelect = el('select', {id: 'audition-to', className: 'audition-select'});
  private readonly status = el('p', {id: 'audition-status', className: 'dim'});
  private readonly list = el('ol', {id: 'audition-list', className: 'audition-list'});
  private readonly result = el('p', {id: 'audition-result', className: 'audition-result'});
  private readonly stopButton = el('button', {id: 'audition-stop', className: 'chip', type: 'button', textContent: 'Stop preview', disabled: true});
  private readonly rateButtons = new Map<FeedbackRating, HTMLButtonElement>();
  private readonly rateNote = el('p', {id: 'audition-rate-note', className: 'dim'});
  private context: AudioContext | null = null;
  private preview: AuditionPreview | null = null;
  private pair: AuditionPair | null = null;
  private menu: AuditionList | null = null;
  private checked: {readonly candidate: AuditionCandidate; readonly result: AuditionResult; readonly clip: AuditionClip | null} | null = null;
  private epoch = 0;
  private abort: AbortController | null = null;
  private songCache = new Map<string, Promise<AuditionSong>>();
  private renderedSongs = '';

  constructor(private readonly deps: AuditionPanelDeps) {
    const listButton = el('button', {id: 'audition-list-btn', className: 'chip', type: 'button', textContent: 'List candidates'});
    const pairButton = el('button', {id: 'audition-current', className: 'chip', type: 'button', textContent: 'Use current pair'});
    listButton.addEventListener('click', () => { void this.listCandidates(); });
    pairButton.addEventListener('click', () => this.useCurrentPair());
    this.stopButton.addEventListener('click', () => this.stop());
    const rates = el('div', {className: 'audition-rate', role: 'group'});
    rates.setAttribute('aria-label', 'Rate this audition');
    for (const rating of FEEDBACK_RATINGS) {
      const b = el('button', {id: `audition-rate-${rating}`, className: 'chip', type: 'button', textContent: FEEDBACK_RATING_LABELS[rating], disabled: true});
      b.addEventListener('click', () => { void this.rateChecked(rating); });
      this.rateButtons.set(rating, b); rates.append(b);
    }
    deps.host.replaceChildren(
      el('div', {className: 'audition-pick'}, el('label', {}, 'Song A ', this.fromSelect), el('label', {}, 'Song B ', this.toSelect), pairButton, listButton),
      this.status, this.list,
      el('div', {className: 'audition-play'}, this.stopButton, this.result), rates, this.rateNote);
    this.status.setAttribute('role', 'status');
    this.result.setAttribute('role', 'status');
    this.say('Pick two songs and list the candidates. Nothing here changes the queue or the live mix.');
  }

  /** True while a preview clip is sounding. */
  get playing(): boolean { return this.preview?.playing ?? false; }
  /** True while the audition is taking the output lock or sounding: the page must not release the lock meanwhile. */
  get ownsOutput(): boolean { return this.claiming || this.playing; }
  private claiming = false;

  /** Refreshes the song pickers when the pack's songs change (keeps the selection when it still exists). */
  renderSongs(songs: readonly AudioAsset[]): void {
    const key = songs.map(s => s.id).join(',');
    if (key === this.renderedSongs) return;
    this.renderedSongs = key;
    for (const [select, index] of [[this.fromSelect, 0], [this.toSelect, 1]] as const) {
      const keep = select.value;
      select.replaceChildren(...songs.map(s => el('option', {value: s.id, textContent: this.deps.titleOf(s.id)})));
      select.value = songs.some(s => s.id === keep) ? keep : songs[Math.min(index, songs.length - 1)]?.id ?? '';
    }
  }

  /** Picks the playing song and the queue head. Never changes the queue. */
  useCurrentPair(): void {
    const {from, to} = this.deps.currentPair();
    if (!from || !to) { this.say('No current pair: play the set and queue a next song, or pick two songs.'); return; }
    this.fromSelect.value = from; this.toSelect.value = to;
    this.say(`Current pair picked: ${this.deps.titleOf(from)} → ${this.deps.titleOf(to)}. Press List candidates.`);
  }

  /** Stops the clip (if any). Safe to call at any time; the page calls it when anything else starts sounding. */
  stop(): void {
    const was = this.playing;
    this.preview?.stop();
    this.stopButton.disabled = true;
    if (was) this.deps.outputReleased();
  }

  /** Cancels any check in flight and stops the clip (page hide). */
  cancel(): void {
    ++this.epoch; this.abort?.abort(); this.abort = null;
    this.stop();
  }

  async dispose(): Promise<void> {
    this.cancel();
    const context = this.context; this.context = null; this.preview = null; this.songCache.clear();
    await context?.close().catch(() => undefined);
  }

  private say(message: string): void { this.status.textContent = message; }

  private audio(): AudioContext {
    if (!this.context) { this.context = new AudioContext(); this.preview = new AuditionPreview(this.context); }
    return this.context;
  }

  private song(loaded: LoadedBrowserPack, id: string): Promise<AuditionSong> {
    const context = this.audio(), key = `${id}@${context.sampleRate}`;
    let task = this.songCache.get(key);
    if (!task) {
      task = (async () => {
        const asset = loaded.pack.assets.find(a => a.id === id && a.source_kind === 'recording');
        if (!asset) throw new Error('That song is not in the loaded set.');
        const recording = await decodeRecording(loaded, context, asset);
        const analysis = await this.deps.cache.analyzeSong(recording, this.deps.runtime);
        if (!analysis.ok) throw new Error(`Song analysis failed: ${analysis.reason}`);
        return {asset, recording, analysis: analysis.analysis};
      })();
      task.catch(() => { this.songCache.delete(key); });
      this.songCache.set(key, task);
      while (this.songCache.size > 4) this.songCache.delete(this.songCache.keys().next().value!);
    }
    return task;
  }

  /** Lists the engine's ranked candidates for the picked pair. Allowed at any time (no audio is rendered or played). */
  async listCandidates(): Promise<void> {
    const epoch = ++this.epoch;
    this.abort?.abort(); this.abort = null;
    this.stop(); this.checked = null; this.renderChecked();
    const loaded = this.deps.loaded(), from = this.fromSelect.value, to = this.toSelect.value;
    if (!loaded) { this.say('The set is still loading.'); return; }
    if (!from || !to || from === to) { this.say('Pick two different songs.'); return; }
    this.say('Analysing the two songs…');
    this.list.replaceChildren();
    try {
      const [a, b] = await Promise.all([this.song(loaded, from), this.song(loaded, to)]);
      if (epoch !== this.epoch) return;
      this.pair = makeAuditionPair(a, b);
      const booth = this.deps.booth(), priors = this.deps.priors();
      this.menu = listAuditionCandidates(this.pair, {...(booth ? {settings: booth.settings} : {}), ...(priors ? {priors} : {})});
      this.renderMenu();
    } catch (error) {
      if (epoch === this.epoch) this.say(`Could not list candidates: ${text(error)}`);
    }
  }

  private renderMenu(): void {
    const menu = this.menu;
    if (!menu) return;
    this.say(`${menu.candidates.length} candidate${menu.candidates.length === 1 ? '' : 's'} for ${this.deps.titleOf(menu.pair.fromId)} → ${this.deps.titleOf(menu.pair.toId)}`
      + ` (${menu.pair.fromBpm} → ${menu.pair.toBpm} BPM, ${menu.pair.band} gap; ${menu.generated} generated, best of each style shown).`
      + ` Exits are from the second half of A. Check one to hear it.`);
    this.list.replaceChildren(...menu.candidates.map(c => {
      const play = el('button', {className: 'chip audition-check', type: 'button', textContent: 'Check & play'});
      play.dataset.candidate = c.id;
      play.addEventListener('click', () => { void this.checkAndPlay(c); });
      const where = `A bar ${c.exitBar} (${c.exitSeconds.toFixed(1)} s${c.exitSection ? `, ${c.exitSection}` : ''})`
        + (c.entrySeconds !== null ? ` → B ${c.entrySeconds.toFixed(1)} s${c.entrySection ? ` (${c.entrySection})` : ''}` : ' → B entry chosen by the planner');
      return el('li', {className: 'audition-item'},
        el('span', {className: 'audition-rank', textContent: `${c.rank}.`}),
        el('span', {className: 'audition-label', textContent: c.label}),
        el('span', {className: 'audition-where dim', textContent: where}),
        el('span', {className: 'audition-notes dim', textContent: c.notes.join(' · ')}),
        play);
    }));
  }

  /** Checks one candidate and plays its clip. Refused while the set player owns the output. */
  async checkAndPlay(candidate: AuditionCandidate): Promise<void> {
    if (this.deps.liveBusy()) {
      this.result.textContent = 'Refused: the set is playing (or paused). Stop the set to audition; the audition never plays over the live mix.';
      return;
    }
    const pair = this.pair;
    if (!pair || !this.menu?.candidates.includes(candidate)) { this.result.textContent = 'List the candidates again first.'; return; }
    const epoch = ++this.epoch;
    this.abort?.abort();
    const abort = this.abort = new AbortController();
    this.stop(); this.checked = null; this.renderChecked();
    this.result.textContent = `Checking ${candidate.label}…`;
    try {
      const booth = this.deps.booth();
      const result = await auditionCandidate(pair, candidate, {context: this.audio(), runtime: this.deps.runtime, precheck: this.deps.precheck,
        ...(booth ? {settings: booth.settings, settingsStamp: booth.stamp} : {}), signal: abort.signal});
      if (epoch !== this.epoch) return;
      if (result.status !== 'pass' && result.status !== 'warn') {
        this.checked = {candidate, result, clip: null}; this.renderChecked();
        return;
      }
      const clip = renderAuditionClip(result);
      if (epoch !== this.epoch) return;
      this.checked = {candidate, result, clip};
      if (this.deps.liveBusy()) { this.renderChecked('Checked, but the set started meanwhile: not played.'); return; }
      this.claiming = true;
      try {
        await this.deps.claimOutput();
        if (epoch !== this.epoch) return;
        const context = this.audio();
        if (context.state !== 'running') await context.resume();
        if (epoch !== this.epoch || this.deps.liveBusy()) return;
        this.preview!.play(clip, this.deps.volume(), () => { this.stopButton.disabled = true; this.deps.outputReleased(); });
      } finally {
        this.claiming = false;
        if (!this.playing) this.deps.outputReleased();
      }
      this.stopButton.disabled = false;
      this.renderChecked();
    } catch (error) {
      if (epoch === this.epoch) this.result.textContent = `Audition failed: ${text(error)}`;
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }

  private renderChecked(extra = ''): void {
    const c = this.checked;
    for (const b of this.rateButtons.values()) b.disabled = !c?.clip || !c.result.record;
    if (!c) { this.rateNote.textContent = ''; return; }
    const r = c.result, status = r.status.toUpperCase();
    this.result.textContent = c.clip
      ? `${c.candidate.label}: pre-check ${status} (${r.reason}). Playing the evaluator's offline render, ${(c.clip.channels[0]!.length / c.clip.sampleRate).toFixed(1)} s`
        + ` (B enters at ${c.clip.marks.T.toFixed(1)} s). ${extra}`.trimEnd()
      : `${c.candidate.label}: ${status}: ${r.reason}. Not played: only a candidate that passed the pre-check can be auditioned.`;
    this.rateNote.textContent = c.clip ? 'Rate this candidate (saved like a live rating, with the booth setting; it feeds learning).' : '';
  }

  /** Records a rating for the checked candidate through the page's feedback path. */
  async rateChecked(rating: FeedbackRating): Promise<void> {
    const c = this.checked;
    if (!c?.clip || !c.result.record) { this.rateNote.textContent = 'Check and play a candidate first.'; return; }
    try {
      const entry = makeTransitionFeedback({plan: c.result.record, rating, device: 'pc', at: new Date().toISOString(),
        measured: {status: c.result.status as 'pass' | 'warn', reason: c.result.reason, fallbackAfterFailedChecks: null}});
      this.rateNote.textContent = `Saving "${FEEDBACK_RATING_LABELS[rating]}"…`;
      const outcome = await this.deps.rate(entry);
      if (this.checked === c) this.rateNote.textContent = `Rated ${FEEDBACK_RATING_LABELS[rating]}: ${c.candidate.label}. ${outcome}`;
    } catch (error) {
      this.rateNote.textContent = `Not saved: ${text(error)}`;
    }
  }
}
