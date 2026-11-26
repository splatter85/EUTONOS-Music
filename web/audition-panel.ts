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
 *
 * EMF-S23 additions (all optional deps; without them the panel is unchanged):
 * - Transition editor: Pin one listed candidate for the exact audio pair; the live DJ then tries exactly that candidate
 *   (pre-checked) and falls back to its ladder with a visible note. A filter narrows the menu by bridge and entry style.
 * - Blind A/B: tick two candidates, check both, then play "Clip 1" and "Clip 2" in a seeded random order and choose.
 *   Which candidate is which stays hidden until the choice; the choice is stored as em.ab-choice.v1 (no free text).
 *   Same refusals as the audition: nothing is checked or played while the set owns the output.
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
import {pinPairKey, type TransitionPin} from './transition-pins.js';
import {AbRound, abCandidateOf, makeAbChoice, newAbSeed, type AbChoiceRecord, type AbChoiceValue} from './ab-protocol.js';

/** EMF-S23: the pin store as the panel sees it (web/transition-pins-store.ts). */
export interface AuditionPinDeps {
  get(fromSha256: string, toSha256: string): TransitionPin | null;
  pin(fromSha256: string, toSha256: string, candidate: AuditionCandidate['spec'], sampleRate: number): Promise<string>;
  unpin(fromSha256: string, toSha256: string): Promise<string>;
}
export const AUDITION_FILTERS = ['all', 'bridges', 'no-bridges', 'layered', 'beatmatched'] as const;
export type AuditionFilter = typeof AUDITION_FILTERS[number];
const FILTER_LABELS: Record<AuditionFilter, string> = {all: 'All styles', bridges: 'Tempo bridges only', 'no-bridges': 'No tempo bridges',
  layered: 'Layered entries only', beatmatched: 'Beatmatched only'};
export function filterAuditionCandidates(list: readonly AuditionCandidate[], filter: AuditionFilter): AuditionCandidate[] {
  return list.filter(c => filter === 'all' || (filter === 'bridges' ? c.bridge !== null : filter === 'no-bridges' ? c.bridge === null
    : filter === 'layered' ? c.recipe.startsWith('fallback-layered-entry/') : c.claims.beatLocked));
}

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
  /** EMF-S23 transition editor (optional). */
  readonly pins?: AuditionPinDeps;
  /** EMF-S23 blind A/B: stores one record; resolves to a plain outcome line (optional). */
  readonly recordAb?: (record: AbChoiceRecord) => Promise<string>;
  /** Seed source for the A/B order (tests); default a random 32-bit seed. */
  readonly abSeed?: () => number;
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
  // EMF-S23
  private readonly filterSelect = el('select', {id: 'audition-filter', className: 'audition-select'});
  private readonly pinLine = el('p', {id: 'audition-pin', className: 'audition-pin'});
  private readonly unpinButton = el('button', {id: 'audition-unpin', className: 'chip', type: 'button', textContent: 'Unpin', hidden: true});
  private readonly abStart = el('button', {id: 'audition-ab-start', className: 'chip', type: 'button', textContent: 'Start blind A/B', disabled: true});
  private readonly abPlay: [HTMLButtonElement, HTMLButtonElement] = [
    el('button', {id: 'audition-ab-play-1', className: 'chip', type: 'button', textContent: 'Play clip 1', disabled: true}),
    el('button', {id: 'audition-ab-play-2', className: 'chip', type: 'button', textContent: 'Play clip 2', disabled: true})];
  private readonly abChoose = new Map<AbChoiceValue, HTMLButtonElement>();
  private readonly abStatus = el('p', {id: 'audition-ab-status', className: 'dim'});
  private readonly abReveal = el('p', {id: 'audition-ab-reveal', className: 'audition-result'});
  private abPicked: string[] = [];
  private ab: {readonly round: AbRound<AuditionCandidate>; readonly clips: readonly [AuditionClip, AuditionClip]; readonly pair: AuditionPair;
    readonly band: string; readonly stamp: SettingsStamp | null; recorded: boolean} | null = null;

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
    this.filterSelect.replaceChildren(...AUDITION_FILTERS.map(f => el('option', {value: f, textContent: FILTER_LABELS[f]})));
    this.filterSelect.addEventListener('change', () => this.renderMenu());
    this.unpinButton.addEventListener('click', () => { void this.unpinPair(); });
    this.abStart.addEventListener('click', () => { void this.startAb(); });
    this.abPlay.forEach((b, slot) => b.addEventListener('click', () => { void this.playAbSlot(slot as 0 | 1); }));
    const abChoices = el('div', {className: 'audition-ab-choose', role: 'group'});
    abChoices.setAttribute('aria-label', 'Blind A/B choice');
    for (const [choice, label] of [['first', 'Prefer clip 1'], ['second', 'Prefer clip 2'], ['none', 'No preference']] as const) {
      const b = el('button', {id: `audition-ab-choose-${choice}`, className: 'chip', type: 'button', textContent: label, disabled: true});
      b.addEventListener('click', () => { void this.chooseAb(choice); });
      this.abChoose.set(choice, b); abChoices.append(b);
    }
    const editor = deps.pins || deps.recordAb;
    deps.host.replaceChildren(
      el('div', {className: 'audition-pick'}, el('label', {}, 'Song A ', this.fromSelect), el('label', {}, 'Song B ', this.toSelect), pairButton, listButton),
      ...(editor ? [el('div', {className: 'audition-pick'}, el('label', {}, 'Show ', this.filterSelect))] : []),
      ...(deps.pins ? [el('div', {className: 'audition-pin-row'}, this.pinLine, this.unpinButton)] : []),
      this.status, this.list,
      el('div', {className: 'audition-play'}, this.stopButton, this.result), rates, this.rateNote,
      ...(deps.recordAb ? [el('div', {className: 'audition-ab'}, el('div', {className: 'audition-play'}, this.abStart, ...this.abPlay), abChoices, this.abStatus, this.abReveal)] : []));
    this.abStatus.setAttribute('role', 'status');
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
    this.resetAb();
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
    const pin = this.currentPin();
    this.renderPin();
    this.abPicked = this.abPicked.filter(id => menu.candidates.some(c => c.id === id));
    const shown = filterAuditionCandidates(menu.candidates, this.filterSelect.value as AuditionFilter || 'all');
    this.list.replaceChildren(...shown.map(c => {
      const play = el('button', {className: 'chip audition-check', type: 'button', textContent: 'Check & play'});
      play.dataset.candidate = c.id;
      play.addEventListener('click', () => { void this.checkAndPlay(c); });
      const extras: HTMLElement[] = [];
      if (this.deps.pins) {
        const pinned = pin?.key === c.key;
        const b = el('button', {className: 'chip audition-pin-btn', type: 'button', textContent: pinned ? 'Pinned' : 'Pin for this pair', disabled: pinned || c.kind === 'cut'});
        b.dataset.candidate = c.id;
        b.addEventListener('click', () => { void this.pinCandidate(c); });
        extras.push(b);
      }
      if (this.deps.recordAb) {
        const box = el('input', {type: 'checkbox', className: 'audition-ab-pick', checked: this.abPicked.includes(c.id)});
        box.dataset.candidate = c.id;
        box.addEventListener('change', () => {
          this.abPicked = box.checked ? [...this.abPicked.filter(id => id !== c.id), c.id].slice(-2) : this.abPicked.filter(id => id !== c.id);
          this.renderMenu();
        });
        extras.push(el('label', {className: 'audition-ab-label dim'}, box, ' A/B'));
      }
      const where = `A bar ${c.exitBar} (${c.exitSeconds.toFixed(1)} s${c.exitSection ? `, ${c.exitSection}` : ''})`
        + (c.entrySeconds !== null ? ` → B ${c.entrySeconds.toFixed(1)} s${c.entrySection ? ` (${c.entrySection})` : ''}` : ' → B entry chosen by the planner');
      return el('li', {className: 'audition-item'},
        el('span', {className: 'audition-rank', textContent: `${c.rank}.`}),
        el('span', {className: 'audition-label', textContent: c.label}),
        el('span', {className: 'audition-where dim', textContent: where}),
        el('span', {className: 'audition-notes dim', textContent: c.notes.join(' · ')}),
        play, ...(extras.length ? [el('span', {className: 'audition-extras'}, ...extras)] : []));
    }));
    if (shown.length < menu.candidates.length) this.list.append(el('li', {className: 'dim'}, `${menu.candidates.length - shown.length} hidden by the filter.`));
    this.renderAb();
  }

  // ---------------------------------------------------------------------------------------------
  // EMF-S23 transition editor
  // ---------------------------------------------------------------------------------------------
  private currentPin(): TransitionPin | null {
    const pair = this.pair;
    return pair && this.deps.pins ? this.deps.pins.get(pair.from.asset.file.sha256, pair.to.asset.file.sha256) : null;
  }
  private renderPin(): void {
    if (!this.deps.pins) return;
    const pin = this.currentPin(), menu = this.menu;
    const listed = pin && menu ? menu.candidates.find(c => c.key === pin.key) : undefined;
    this.pinLine.textContent = !this.pair ? 'List a pair to pin a handover for it.'
      : pin ? `Pinned for this pair: ${listed ? listed.label : pin.candidate.recipe} (A bar ${pin.candidate.exitBar + 1}). The live DJ tries exactly this, pre-checked; if it fails it uses its own choice and says so.`
      : 'No pin for this pair: the live DJ chooses as usual.';
    this.unpinButton.hidden = !pin;
  }
  /** Pins one listed candidate for the listed pair (the live DJ pre-checks it at Next). */
  async pinCandidate(candidate: AuditionCandidate): Promise<void> {
    const pair = this.pair, pins = this.deps.pins;
    if (!pair || !pins || !this.menu?.candidates.includes(candidate)) { this.pinLine.textContent = 'List the candidates again first.'; return; }
    try {
      const outcome = await pins.pin(pair.from.asset.file.sha256, pair.to.asset.file.sha256, candidate.spec, pair.sampleRate);
      this.renderMenu();
      this.pinLine.textContent = `${this.pinLine.textContent} ${outcome}`.trim();
    } catch (error) { this.pinLine.textContent = `Not pinned: ${text(error)}`; }
  }
  async unpinPair(): Promise<void> {
    const pair = this.pair, pins = this.deps.pins;
    if (!pair || !pins) return;
    try {
      const outcome = await pins.unpin(pair.from.asset.file.sha256, pair.to.asset.file.sha256);
      this.renderMenu();
      this.pinLine.textContent = `${this.pinLine.textContent} ${outcome}`.trim();
    } catch (error) { this.pinLine.textContent = `Not unpinned: ${text(error)}`; }
  }

  // ---------------------------------------------------------------------------------------------
  // EMF-S23 blind A/B
  // ---------------------------------------------------------------------------------------------
  private resetAb(): void {
    this.ab = null; this.abReveal.textContent = '';
    this.renderAb();
  }
  private renderAb(): void {
    if (!this.deps.recordAb) return;
    const round = this.ab, deciding = !!round && !round.round.revealed;
    this.abStart.disabled = this.abPicked.length !== 2 || deciding;
    this.abPlay.forEach(b => { b.disabled = !deciding; });
    for (const b of this.abChoose.values()) b.disabled = !deciding;
    if (!round) this.abStatus.textContent = this.abPicked.length === 2 ? 'Two candidates ticked: start a blind A/B.' : 'Tick two candidates (A/B) to compare them blind.';
  }
  /** Checks both ticked candidates; when both pass, opens a blind round. Refused while the set owns the output. */
  async startAb(): Promise<void> {
    if (this.deps.liveBusy()) { this.abStatus.textContent = 'Refused: the set is playing (or paused). Stop the set to run an A/B; it never plays over the live mix.'; return; }
    const pair = this.pair, menu = this.menu;
    const picked = this.abPicked.map(id => menu?.candidates.find(c => c.id === id)).filter((c): c is AuditionCandidate => !!c);
    if (!pair || !menu || picked.length !== 2) { this.abStatus.textContent = 'Tick two listed candidates first.'; return; }
    const epoch = ++this.epoch;
    this.abort?.abort();
    const abort = this.abort = new AbortController();
    this.stop(); this.checked = null; this.renderChecked(); this.resetAb();
    this.abStart.disabled = true;
    // No candidate names from here until the choice: the order is hidden.
    this.abStatus.textContent = 'Checking both clips…';
    try {
      const booth = this.deps.booth(), clips: AuditionClip[] = [];
      for (const c of picked) {
        const result = await auditionCandidate(pair, c, {context: this.audio(), runtime: this.deps.runtime, precheck: this.deps.precheck,
          ...(booth ? {settings: booth.settings, settingsStamp: booth.stamp} : {}), signal: abort.signal});
        if (epoch !== this.epoch) return;
        if (result.status !== 'pass' && result.status !== 'warn') {
          this.abStatus.textContent = `One of the two clips did not pass its pre-check (${result.status.toUpperCase()}); an A/B needs two playable clips.`;
          this.renderAb();
          return;
        }
        clips.push(renderAuditionClip(result));
      }
      if (epoch !== this.epoch) return;
      const seed = (this.deps.abSeed ?? newAbSeed)() >>> 0;
      const round = new AbRound(pinPairKey(pair.from.asset.file.sha256, pair.to.asset.file.sha256), [picked[0]!, picked[1]!], seed);
      const byCandidate = new Map(picked.map((c, i) => [c.id, clips[i]!]));
      this.ab = {round, pair, band: menu.pair.band, stamp: booth?.stamp ?? null, recorded: false,
        clips: [byCandidate.get(round.slotCandidate(0).id)!, byCandidate.get(round.slotCandidate(1).id)!]};
      this.abStatus.textContent = 'Blind A/B ready: play Clip 1 and Clip 2 (in any order, as often as you like), then choose. Which is which stays hidden until you choose.';
      this.renderAb();
    } catch (error) {
      if (epoch === this.epoch) { this.abStatus.textContent = `A/B failed: ${text(error)}`; this.renderAb(); }
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }
  /** Plays one blind slot through the preview (same single-owner rules as the audition). */
  async playAbSlot(slot: 0 | 1): Promise<void> {
    const ab = this.ab;
    if (!ab || ab.round.revealed) return;
    if (this.deps.liveBusy()) { this.abStatus.textContent = 'Refused: the set is playing (or paused). Stop the set to run an A/B.'; return; }
    this.stop();
    this.claiming = true;
    try {
      await this.deps.claimOutput();
      if (this.ab !== ab || this.deps.liveBusy()) return;
      const context = this.audio();
      if (context.state !== 'running') await context.resume();
      if (this.ab !== ab || this.deps.liveBusy()) return;
      this.preview!.play(ab.clips[slot], this.deps.volume(), () => { this.stopButton.disabled = true; this.deps.outputReleased(); });
      this.stopButton.disabled = false;
      this.abStatus.textContent = `Playing clip ${slot + 1}. Choose when you are ready; which is which stays hidden until then.`;
    } catch (error) { this.abStatus.textContent = `Could not play: ${text(error)}`; }
    finally {
      this.claiming = false;
      if (!this.playing) this.deps.outputReleased();
    }
  }
  /** Records the choice (em.ab-choice.v1) and only then reveals which candidate was which. */
  async chooseAb(choice: AbChoiceValue): Promise<void> {
    const ab = this.ab, record = this.deps.recordAb;
    if (!ab || ab.round.revealed || !record) return;
    this.stop();
    ab.round.choose(choice);
    const [c0, c1] = ab.round.candidates;
    let outcome: string;
    try {
      const entry = makeAbChoice({pair: ab.round.pair, candidates: [abCandidateOf(c0), abCandidateOf(c1)], band: ab.band, seed: ab.round.seed,
        choice, settings: ab.stamp, at: new Date()});
      outcome = await record(entry);
      ab.recorded = true;
    } catch (error) { outcome = `Not saved: ${text(error)}`; }
    if (this.ab !== ab) return;
    const name = (slot: 0 | 1): string => ab.round.slotCandidate(slot).label;
    this.abReveal.textContent = `Clip 1 was ${name(0)}; clip 2 was ${name(1)}. You chose ${choice === 'none' ? 'no preference' : `clip ${choice === 'first' ? 1 : 2} (${name(choice === 'first' ? 0 : 1)})`}. ${outcome}`;
    this.abStatus.textContent = 'A/B decided. Tick two candidates for another round.';
    this.renderAb();
  }
  /** Read-only view of the current blind round (tests and the browser check). */
  abView(): ReturnType<AbRound<AuditionCandidate>['view']> | null { return this.ab?.round.view() ?? null; }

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
