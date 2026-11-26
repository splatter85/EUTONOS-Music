import {installMcMonitor} from './mc-monitor.js';
import {PageLibrary, PlaybackHistory, mountLibraryPanel, restorePagePreferences} from './page-library.js';
/**
 * EUTONOS Studio: one page with Produce, DJ Booth and Library tabs over the existing
 * engines. It adds no new audio path: the DJ is the S03/S05 DeterministicDj, the pattern
 * sampler is the S04 SmallPlayer procedural path, and saved patterns use the S11 library.
 * The AI generator is the separate local Music Studio service (optional, loopback only).
 * One playback owner per page: starting any engine stops the others first.
 */
import {PAIR_SEARCH_MODES, type PairSearchMode} from './engine-journal.js';
import {loadBrowserPack, type LoadedBrowserPack} from '../src/browser-pack.js';
import {SmallPlayer, type PlayerSnapshot} from '../src/player.js';
import type {MixRecipe} from '../src/mix-planner.js';
import {DeterministicDj, type DjHandoff} from '../src/dj.js';
import {CONTROL_VERSION, type ControlRequest} from '../src/control.js';
import type {AudioAsset, MusicState} from '../src/pack-types.js';
import {compilePhrase, type ProceduralPlan, type S01PhraseState} from '../src/phrase-plan.js';
import {MusicLibrary, type MusicLibrarySnapshot} from '../src/library.js';
import {IndexedDbLibraryStorage} from '../src/library-indexeddb.js';
import {captureRecipeReplay} from '../src/recipe-library.js';
import {decodeWav} from '../src/audio-analysis.js';
import {AUTO_BARS, autoDecision, describeSetMix, entryStyleText, moveTarget, NEXT_BARS, recipeLabel, SongEntries, transitionReadout, triedFirst, type AutoBars, type NextBars} from './set-mode.js';
import {handoverSentence} from './mix-structure.js';
import type {TransitionPlanRecord} from './transition-policy.js';
import {FEEDBACK_RATING_LABELS, FEEDBACK_TAG_LABELS, FEEDBACK_TAGS, isFeedbackRating, type FeedbackRating, type FeedbackTag} from './feedback-vocabulary.js';
import {makeTransitionFeedback, type FeedbackDevice, type FeedbackMeasured} from './transition-feedback.js';
import {FeedbackStore} from './transition-feedback-store.js';
import {PriorsStore} from './transition-priors-store.js';
import {DjSettingsStore} from './dj-settings-store.js';
import {SettingsCard} from './dj-settings-ui.js';
import {describeSnapshot, resolveDjSettings, summarizeSnapshot} from './dj-settings.js';
import {AutonomousPerformer, performerPlan, performerStatus, type PerformerPlan} from './autonomous-performer.js';
import {PhoneAutoStart, PhoneStream, relayFromLocation, takeRelayToken} from './phone-stream.js';
import {SetDeckControls} from './deck-controls.js';
import {PerformControls} from './perform-controls.js';
import {HotCueStore} from './hot-cue-store.js';
import {TransitionPinStore, type PinSaveOutcome} from './transition-pins-store.js';
import {AbChoiceStore, type AbSaveOutcome} from './ab-choice-store.js';
import {QueueReorderPanel} from './queue-reorder-panel.js';
import {dossierGridHint} from './transport-map.js';
import {identityOfAsset} from './song-dossier.js';
import {PersistentSetAnalysisCache} from './set-analysis-cache.js';
import {SetSongList, type SongRater} from './set-song-list.js';
import {StudioDossiers} from './studio-dossiers.js';
import {browserMixPrecheck} from './mix-precheck.js';
import {precheckLabel} from './mix-precheck-data.js';
import {QUEUE_LIMIT, type PhoneCommand, type TransitionInfo} from './phone-protocol.js';
import {AudioGate} from './audio-gate.js';
import {DjSourcesStore} from './dj-sources-store.js';
import {SourcesCard} from './dj-sources-ui.js';
import {songSourceText, stampOfSong, type PairSourceStamp, type PoolSong} from './dj-sources.js';
import {phoneTransition as basePhoneTransition} from './phone-transition.js';
import {phonePerformance} from './phone-performance.js';
import {AuditionPanel} from './audition-panel.js';
import {browserMixPreparation} from '../src/mix-transition.js';
import {settingsStamp, transitionSettingsOf} from './dj-settings.js';
/**
 * Part B: the phone handover card with the mix-structure@1 position ("leaves in the breakdown at bar 33,
 * enters Hazy Harbor at its first drop (bar 17)") and which candidates were tried first and why. Added here
 * so the phone files stay untouched; the phone shows these existing text fields as they are.
 */
function phoneTransition(summary: Parameters<typeof basePhoneTransition>[0], fallback?: {readonly failedChecks: number}): TransitionInfo {
  const info = basePhoneTransition(summary, fallback), set = summary.set;
  const dissolve = summary.recipe === 'fallback-filter-dissolve' || summary.recipe === 'fallback-tone-dissolve';
  const tried = triedFirst(summary, 200);
  // Owner decisions 2026-11-16: the layered entry style and its plain sentence ride the existing text fields.
  const style = entryStyleText(summary, set ? titleOf(set.fromId) : undefined, set ? titleOf(set.toId) : undefined);
  const layered = summary.recipe === 'fallback-layered-entry' || summary.recipe === 'layered-entry';
  return {...info,
    ...(dissolve ? {recipe: recipeLabel(summary.recipe)} : {}),
    ...(layered || style.label ? {recipe: `${layered ? recipeLabel(summary.recipe) : info.recipe} · ${style.label || 'layered'}${style.sentence ? `: ${style.sentence}` : ''}`.slice(0, 240)} : {}),
    // The card's "enters at m:ss" stays first (existing field shape); the structure sentence follows it.
    ...(set?.structure ? {entry: `${info.entry ? `${info.entry} · ` : ''}${handoverSentence(set.structure, titleOf(set.toId))}`.slice(0, 240)} : {}),
    ...(tried ? {fallback: `${info.fallback ? `${info.fallback}. ` : ''}${tried}`.slice(0, 240)} : {})};
}

const PACKS = {
  rated: {manifest: '/local/s16-rated/pack/manifest.json', label: 'Rated takes (local audition)'},
  s01: {manifest: '/fixtures/s01/manifest.json', label: 'S01 original'},
  'mock-fl': {manifest: '/generated/s06-mock-fl/pack/manifest.json', label: 'S06 imported mock'},
  fl: {manifest: '/local/s09-fl/pack/manifest.json', label: 'S09 real FL (owner-local)'},
  // S18: the same served folder holds a set import (`import:rated -- --set loved-liked`).
  set: {manifest: '/local/s16-rated/pack/manifest.json', label: 'Rated set (any-to-any, local)'},
} as const;
type PackChoice = keyof typeof PACKS;
type Tab = 'produce' | 'dj' | 'library';
const STUDIO_API = 'http://127.0.0.1:7870';
const LOCK = 'eutonos-music-s02-playback';
const ACTIVE = ['loading', 'scheduled', 'playing', 'paused'];

const params = new URLSearchParams(location.search);
const requestedPack = params.get('pack') ?? 's01';
const packChoice: PackChoice | null = Object.hasOwn(PACKS, requestedPack) ? requestedPack as PackChoice : null;
/** S18 any-to-any set: no authored routes, automatic mix only, Next/Auto move the music. */
const isSet = packChoice === 'set';
/** Engine increment 3 (pair-search@1): off by default; `?pairsearch=shadow|live` or the Why panel select turn it on. */
const requestedPairSearch = params.get('pairsearch');
/** DJ booth settings: the pair search mode is now a setting; this URL flag stays as an override that wins over it. */
const urlPairSearch: PairSearchMode | null = (PAIR_SEARCH_MODES as readonly string[]).includes(requestedPairSearch ?? '') ? requestedPairSearch as PairSearchMode : null;
let pairSearchMode: PairSearchMode = urlPairSearch ?? 'off';
const phoneRelay = relayFromLocation(location.search);
// Read (and strip from the address bar) a relay token on every Studio page, not only the set page.
const phoneToken = takeRelayToken(phoneRelay);
/**
 * DJ song sources: with a PC relay connected the song pool is the union of the ticked sources, served by the relay as a virtual
 * set pack. `?sources=legacy` (or no relay) keeps the older rated-set import from local/s16-rated.
 */
const sourcesActive = isSet && !!phoneToken && params.get('sources') !== 'legacy';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing UI element: ${id}`);
  return found as T;
};
const setText = (id: string, value: string): void => { const t = $(id); if (t.textContent !== value) t.textContent = value; };
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const clock = (s: number): string => {
  const v = Math.max(0, s), m = Math.floor(v / 60);
  return `${m}:${(v - m * 60).toFixed(1).padStart(4, '0')}`;
};
const make = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: (Node | string)[]) => {
  const node = Object.assign(document.createElement(tag), props); node.append(...kids); return node;
};
function button(label: string, onClick: () => void, cls = 'chip', aria?: string): HTMLButtonElement {
  const b = make('button', {type: 'button', className: cls, textContent: label});
  if (aria) b.setAttribute('aria-label', aria);
  b.addEventListener('click', onClick);
  return b;
}

// ---------- shared state ----------
interface RatedCatalog {
  schema_version: 'eutonos.rated-catalog.v1';
  takes: {id: string; title: string; rating: 'love' | 'like' | 'dislike'; tempo: {bpm: number | null; source: string}}[];
  pair: null | {take_ids: [string, string]; asset_ids: [string, string]; grid: string};
  set?: null | {take_ids: string[]; asset_ids: string[]};
}
let ratedCatalog: RatedCatalog | null = null;
let loaded: LoadedBrowserPack | null = null;
const setAnalyses = isSet ? new PersistentSetAnalysisCache() : null;
let deckAssets: {a: AudioAsset; b: AudioAsset} | null = null;
const peaks = new Map<string, Float32Array | null>();
let djNeedsMute = false;
let dj: DeterministicDj | null = null;
let djPlayer: SmallPlayer | null = null;
let sampler: SmallPlayer | null = null;
let handoffMode: DjHandoff = 'direct';
let mixRecipe: MixRecipe | 'auto' = 'auto';
let muted = false;
let pauseReason = '';
let ownership: Promise<void> | null = null, releaseLock: (() => void) | null = null, leaseEpoch = 0;
const preview = $<HTMLAudioElement>('preview');
let previewing: string | null = null;
let previewEpoch = 0;
/** Engine increment 8: the offline audition panel (set page only). Its own preview context; never the live master. */
let auditionPanel: AuditionPanel | null = null;

function releaseOwnership(): void { ++leaseEpoch; releaseLock?.(); releaseLock = null; ownership = null; }
function acquireOwnership(): Promise<void> {
  if (ownership) return ownership;
  const epoch = leaseEpoch;
  ownership = new Promise<void>((resolve, reject) => {
    void navigator.locks.request(LOCK, {ifAvailable: true}, lock => {
      if (epoch !== leaseEpoch) { reject(new Error('Playback was cancelled.')); return; }
      if (!lock) { reject(new Error('Another tab is playing. Press Stop there, then Play here.')); return; }
      return new Promise<void>(release => { releaseLock = release; resolve(); });
    }).catch(reject);
  }).catch(error => { if (epoch === leaseEpoch) ownership = null; throw error; });
  return ownership;
}
const djActive = (): boolean => !!dj && ACTIVE.includes(dj.snapshot().player.state);
const samplerActive = (): boolean => !!sampler && ACTIVE.includes(sampler.snapshot().state);
/** One owner: stop whatever else is sounding before `kind` starts. */
async function takeOver(kind: 'dj' | 'sampler' | 'preview' | 'audition'): Promise<void> {
  if (kind !== 'audition') auditionPanel?.stop();
  if (kind !== 'preview' && previewing) stopPreview();
  if (kind !== 'sampler' && samplerActive()) { sampler!.stop(); renderSampler(); }
  if (kind !== 'dj' && djActive()) await send({type: 'transport', action: 'stop'});
}

// ---------- tabs ----------
const tabs: Record<Tab, HTMLButtonElement> = {produce: $('tab-produce'), dj: $('tab-dj'), library: $('tab-library')};
let currentTab: Tab = 'dj';
function showTab(tab: Tab, focus = false): void {
  currentTab = tab;
  for (const [key, el] of Object.entries(tabs) as [Tab, HTMLButtonElement][]) {
    const on = key === tab;
    el.setAttribute('aria-selected', String(on)); el.tabIndex = on ? 0 : -1;
    $(`panel-${key}`).hidden = !on;
  }
  if (focus) tabs[tab].focus();
  const url = new URL(location.href); url.searchParams.set('tab', tab); history.replaceState(null, '', url);
  if (tab === 'library') void refreshLibrary();
  if (tab !== 'dj') void refreshTakes();
}
const order: Tab[] = ['produce', 'dj', 'library'];
for (const tab of order) {
  tabs[tab].addEventListener('click', () => showTab(tab));
  tabs[tab].addEventListener('keydown', event => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (step) { event.preventDefault(); showTab(order[(order.indexOf(tab) + step + 3) % 3]!, true); }
  });
}

// ---------- top bar ----------
const packInput = $<HTMLSelectElement>('pack');
const volume = $<HTMLInputElement>('master-volume');
const muteButton = $<HTMLButtonElement>('master-mute');
packInput.addEventListener('change', () => {
  const url = new URL(location.href); url.searchParams.set('pack', packInput.value); url.searchParams.set('tab', currentTab);
  location.assign(url.href);
});
volume.addEventListener('input', () => {
  const v = Number(volume.value); dj?.setVolume(v); sampler?.setVolume(v); preview.volume = v;
});
muteButton.addEventListener('click', () => {
  muted = !muted; sampler?.setMuted(muted); preview.muted = muted;
  if (dj) void send({type: 'transport', action: muted ? 'mute' : 'unmute'});
  renderTop();
});
function renderTop(): void {
  muteButton.setAttribute('aria-pressed', String(muted)); muteButton.textContent = muted ? 'Muted' : 'Mute';
  packInput.disabled = !packChoice || djActive() || samplerActive();
}

// ---------- DJ booth ----------
type Action = ControlRequest extends infer R ? R extends ControlRequest ? Omit<R, 'schemaVersion' | 'commandId' | 'expectedRevision' | 'source'> : never : never;
const djError = $('dj-error');
const setDeckControls = isSet ? new SetDeckControls(() => djPlayer) : null;
/** S22 increment 1: beat jump, quantize and grid nudge (created with the set-mode stores below). */
let performControls: PerformControls | null = null;
function getDj(): DeterministicDj {
  if (dj) return dj;
  if (!loaded) throw new Error('The pack is still loading.');
  const route = loaded.pack.routes[0];
  if (!route && !isSet) throw new Error('This pack has no A → B route.');
  djPlayer = new SmallPlayer(new AudioContext(), loaded, isSet ? null : route!.id, undefined, setAnalyses ?? undefined,
    isSet ? browserMixPrecheck : null);
  dj = new DeterministicDj(djPlayer, loaded, 'explore', {handoff: handoffMode, mix: {recipe: mixRecipe}});
  if (isSet) dj.setSetBoundary({bars: nextBars, anchor: 'song'});
  if (isSet) applySettings(); // DJ booth settings (pair search, allowed styles, stretch, wait, explore level) before the first plan
  dj.setVolume(Number(volume.value)); djNeedsMute = muted;
  // Owner clarification 2026-11-16: explore (seeded, logged random styles) is the default for set Auto/Next.
  if (isSet) queueMicrotask(applyExplore);
  return dj;
}
const makeRequest = (c: DeterministicDj, action: Action): ControlRequest =>
  ({...action, schemaVersion: CONTROL_VERSION, commandId: crypto.randomUUID(), expectedRevision: c.snapshot().control.revision, source: 'manual'}) as ControlRequest;
async function send(action: Action): Promise<void> {
  djError.textContent = '';
  try {
    const controller = getDj();
    const isPlay = action.type === 'transport' && action.action === 'play';
    if (action.type === 'nextSong') dossiers?.promote(controller.snapshot().control.queue[0]?.trackId ?? null);
    if (isPlay) await takeOver('dj');
    if (djNeedsMute) { djNeedsMute = false; if (!(action.type === 'transport' && action.action === 'mute')) await controller.request(makeRequest(controller, {type: 'transport', action: 'mute'})); }
    const owner = isPlay ? acquireOwnership() : undefined;
    let result = await controller.request(makeRequest(controller, action), owner);
    if (result.receipt.status === 'rejected' && result.receipt.code === 'stale-revision') {
      result = await controller.request(makeRequest(controller, action), owner);
    }
    if (dj !== controller) return;
    if (result.execution.status === 'failed' || result.receipt.status === 'rejected') djError.textContent = result.execution.reason;
    if (isPlay && result.execution.status !== 'failed') pauseReason = '';
  } catch (error) { djError.textContent = message(error); }
  finally { renderDj(); }
}
$('dj-play').addEventListener('click', () => { void send({type: 'transport', action: 'play'}); });
$('dj-pause').addEventListener('click', () => {
  void send({type: 'transport', action: dj?.snapshot().player.state === 'paused' ? 'play' : 'pause'});
});
$('dj-stop').addEventListener('click', () => { pauseReason = ''; void send({type: 'transport', action: 'stop'}); });
$('dj-next').addEventListener('click', () => {
  // S18: a manual Next lands on the next 4- or 8-bar boundary of the playing song.
  if (isSet && dj) dj.setSetBoundary({bars: nextBars, anchor: 'song'});
  void send({type: 'nextSong'});
});
$('dj-cancel').addEventListener('click', () => { void send({type: 'cancelNext'}); });
// EMF-S24: Hold withdraws the autonomous performer's not-yet-audible intents at once (not at the next tick).
$('dj-hold').addEventListener('click', () => { void send({type: 'hold', enabled: !dj?.snapshot().control.requested.hold}).then(() => { if (isSet) runPerformer(); }); });
$('queue-a').addEventListener('click', () => { if (deckAssets) void send({type: 'queueTrack', trackId: deckAssets.a.id}); });
$('queue-b').addEventListener('click', () => { if (deckAssets) void send({type: 'queueTrack', trackId: deckAssets.b.id}); });
for (const pad of Array.from(document.querySelectorAll<HTMLButtonElement>('#state-pads button'))) {
  pad.addEventListener('click', () => { void send({type: 'setState', state: pad.dataset.state as MusicState}); });
}
function setMode(mode: DjHandoff): void {
  handoffMode = packChoice === 'rated' ? 'direct' : isSet ? 'mix' : mode;
  dj?.setHandoff(handoffMode); renderDj();
}
$('mode-direct').addEventListener('click', () => setMode('direct'));
$('mode-hybrid').addEventListener('click', () => setMode('hybrid'));
$('mode-mix').addEventListener('click', () => setMode('mix'));
$('mix-recipe').addEventListener('change', () => {
  const value = $<HTMLSelectElement>('mix-recipe').value;
  if (!['auto', 'blend', 'dual-ramp', 'filter-sweep', 'loudness-match', 'cut', 'tempo-ramp', 'loop-extend', 'brake'].includes(value)) return;
  mixRecipe = value as MixRecipe | 'auto';
  dj?.setMixOptions({recipe: mixRecipe});
  // A selector changes future requests only; committed sources and plan data keep ownership.
  renderDj();
});

function titleOf(id: string | null): string {
  if (id === null) return 'Nothing';
  if (loaded?.pack.recipes.some(r => r.id === id)) return 'Bridge pattern';
  return loaded?.pack.assets.find(a => a.id === id)?.title ?? id;
}
function computePeaks(asset: AudioAsset, buckets = 400): Float32Array | null {
  const bytes = loaded?.files.get(asset.file.path);
  if (!bytes) return null;
  try {
    const wav = decodeWav(bytes), out = new Float32Array(buckets), per = Math.max(1, Math.floor(wav.frames / buckets));
    for (let b = 0; b < buckets; b++) {
      let max = 0;
      for (let i = b * per, end = Math.min(wav.frames, i + per); i < end; i += 4) {
        for (const ch of wav.samples) { const v = Math.abs(ch[i] ?? 0); if (v > max) max = v; }
      }
      out[b] = max;
    }
    let top = 0; for (const v of out) top = Math.max(top, v);
    if (top > 0) for (let b = 0; b < buckets; b++) out[b] = out[b]! / top;
    return out;
  } catch { return null; }
}
function drawWave(canvas: HTMLCanvasElement, data: Float32Array | null, color: string, progress: number | null, live: boolean): void {
  const ctx = canvas.getContext('2d'); if (!ctx) return;
  const w = canvas.width, h = canvas.height, mid = h / 2;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#1a1f26'; for (let x = 0; x < w; x += w / 8) ctx.fillRect(Math.round(x), 0, 1, h);
  if (!data) { ctx.fillStyle = '#4a515c'; ctx.font = '13px system-ui'; ctx.fillText('No waveform', 12, mid + 4); return; }
  const bar = w / data.length, cut = progress === null ? -1 : progress * w;
  for (let i = 0; i < data.length; i++) {
    const x = i * bar, amp = Math.max(1, data[i]! * (mid - 6));
    ctx.fillStyle = x < cut ? color : live ? `${color}88` : `${color}55`;
    ctx.fillRect(x, mid - amp, Math.max(1, bar - 1), amp * 2);
  }
  if (progress !== null) { ctx.fillStyle = '#ffffff'; ctx.fillRect(Math.round(cut), 0, 2, h); }
}
/** Seconds into the asset for its current voice, from the audio clock (not measured output). */
function deckPosition(asset: AudioAsset): number | null {
  const player = dj?.snapshot().player;
  if (!player) return null;
  const voice = player.voices.find(v => v.source.id === asset.id && v.start.engineGeneration === player.engineGeneration);
  if (!voice) return null;
  const rate = player.sampleRate, duration = asset.file.frames / asset.file.sample_rate;
  const offset = duration - (voice.endFrame - voice.start.frame) / rate;
  return Math.min(duration, Math.max(offset, offset + (player.currentFrame - voice.start.frame) / rate));
}
const bridgeText = {'lead-in': 'Bridge coming in — A fades out over one bar', bridge: 'Bridge pattern playing between the songs',
  tail: 'B is in — the bridge fades away', complete: 'Mix complete'} as const;
let lastQueueKey = '';
function renderDj(): void {
  const snap = dj?.snapshot(), player = snap?.player, control = snap?.control, state = player?.state ?? 'idle';
  const running = ACTIVE.includes(state);
  const ready = !!loaded && (isSet || !!deckAssets);
  for (const id of ['dj-play', 'dj-stop', 'dj-next', 'dj-hold', 'queue-a', 'queue-b', 'mode-direct', 'mode-hybrid', 'mode-mix']) $<HTMLButtonElement>(id).disabled = !ready;
  const play = $<HTMLButtonElement>('dj-play'), pause = $<HTMLButtonElement>('dj-pause');
  play.disabled = !ready || (running && state !== 'paused');
  play.classList.toggle('is-on', state === 'playing');
  pause.disabled = !ready || !running; pause.textContent = state === 'paused' ? '▶' : '❚❚';
  pause.setAttribute('aria-label', state === 'paused' ? 'Resume' : 'Pause');
  $<HTMLButtonElement>('dj-cancel').disabled = !ready || (player?.mix?.phase !== 'preparing' && (!snap?.pending || snap.pending.phase !== 'scheduled'
    || (player?.handoff != null && player.handoff.phase !== 'scheduled')));
  $<HTMLButtonElement>('mode-hybrid').disabled = !ready || packChoice === 'rated' || isSet || !loaded?.pack.recipes.length;
  $<HTMLButtonElement>('mode-mix').disabled = !ready || packChoice === 'rated';
  $<HTMLButtonElement>('mode-direct').disabled = !ready || isSet;
  if (isSet) for (const id of ['queue-a', 'queue-b']) $<HTMLButtonElement>(id).hidden = true;
  setText('mode-direct', packChoice === 'rated' ? 'Direct cut' : 'Crossfade');
  $('rated-transition-help').hidden = packChoice !== 'rated';
  $('mix-recipe-control').hidden = handoffMode !== 'mix' || packChoice === 'rated';
  $<HTMLSelectElement>('mix-recipe').disabled = !ready;
  const hold = control?.requested.hold ?? false;
  $('dj-hold').setAttribute('aria-pressed', String(hold)); setText('dj-hold', hold ? 'Hold on' : 'Hold');
  $('mode-direct').setAttribute('aria-checked', String(handoffMode === 'direct'));
  $('mode-hybrid').setAttribute('aria-checked', String(handoffMode === 'hybrid'));
  $('mode-mix').setAttribute('aria-checked', String(handoffMode === 'mix'));
  const requestedState = control?.requested.state ?? 'explore';
  for (const pad of Array.from(document.querySelectorAll<HTMLButtonElement>('#state-pads button'))) {
    pad.disabled = !ready; pad.setAttribute('aria-pressed', String(pad.dataset.state === requestedState));
  }
  // decks
  if (deckAssets) {
    for (const side of ['a', 'b'] as const) {
      const asset = deckAssets[side], live = !!player?.now.includes(asset.id) && running;
      const pos = deckPosition(asset), duration = asset.file.frames / asset.file.sample_rate;
      $(`deck-${side}`).classList.toggle('is-live', live);
      drawWave($<HTMLCanvasElement>(`deck-${side}-wave`), peaks.get(asset.id) ?? null, side === 'a' ? '#22d3ee' : '#f59e0b', pos === null ? null : pos / duration, live);
      setText(`deck-${side}-time`, clock(pos ?? 0));
      setText(`deck-${side}-remain`, `-${clock(duration - (pos ?? 0))}`);
    }
  }
  // crossfader
  let knob = 0;
  const hybrid = player?.handoff && !['scheduled', 'complete'].includes(player.handoff.phase);
  if (player && deckAssets) {
    const hasA = player.now.includes(deckAssets.a.id), hasB = player.now.includes(deckAssets.b.id);
    if (hybrid) knob = player.handoff!.phase === 'lead-in' ? 0.3 : player.handoff!.phase === 'bridge' ? 0.5 : 0.75;
    else if (hasA && hasB && player.transitionAt && player.transitionEnd) {
      const span = player.transitionEnd.frame - player.transitionAt.frame;
      const p = span > 0 ? Math.min(1, Math.max(0, (player.currentFrame - player.transitionAt.frame) / span)) : 0.5;
      const aFirst = (player.voices.find(v => v.source.id === deckAssets!.a.id)?.start.frame ?? 0) <= (player.voices.find(v => v.source.id === deckAssets!.b.id)?.start.frame ?? 0);
      knob = aFirst ? p : 1 - p;
    } else knob = hasB && !hasA ? 1 : 0;
  }
  $('xf-knob').style.left = `${knob * 100}%`;
  $('bridge-lamp').classList.toggle('is-on', !!hybrid);
  const status = state === 'loading' ? 'Getting ready…' : state === 'closed' ? 'Player closed — reload the page.'
    : state === 'ended' ? 'Set finished. Press ▶ to start again.' : state === 'paused' ? pauseReason || 'Paused'
    : player?.handoff && player.handoff.phase !== 'scheduled' ? bridgeText[player.handoff.phase]
    : player?.mix?.phase === 'preparing' ? player.mix.reason
    : isSet && player?.mix?.phase === 'unavailable' ? player.mix.reason
    : isSet && player?.mix?.summary?.set && player.transition === 'scheduled' && player.transitionInSeconds !== null
      ? `${describeSetMix(player.mix.summary)} · starts in ${player.transitionInSeconds.toFixed(1)}s`
    : isSet && player?.mix?.summary?.set && player.transition === 'mixing' ? `Handing over now · ${describeSetMix(player.mix.summary)}`
    : player?.mix?.phase === 'fallback' && player.transition !== 'complete' ? 'Not sure about this pair — using the plain crossfade instead'
    : player?.mix?.summary && player.transition === 'scheduled' ? `${describeSetMix(player.mix.summary)} · starts in ${player.transitionInSeconds?.toFixed(1)}s`
    : player?.mix?.phase === 'prelude' ? `A prelude is playing; B has not entered${player.mix.summary ? ` · ${describeSetMix(player.mix.summary)}` : ''}`
    : player?.mix?.phase === 'mixing' ? `Handing over A → B${player.mix.summary ? ` · ${describeSetMix(player.mix.summary)}` : ''}`
    : player?.transition === 'mixing' ? 'Crossfading A → B' : player?.transition === 'complete' ? 'Mix complete'
    : player?.transition === 'scheduled' && player.transitionInSeconds !== null ? `Mix starts in ${player.transitionInSeconds.toFixed(1)}s (on the next phrase)`
    : state === 'playing' ? isSet ? 'Playing — press Next (or turn Auto on) to move to the next queued song' : 'Playing — press “Mix to next” when you want B'
    : state === 'scheduled' ? 'Starting on the beat…'
    : ready ? isSet ? 'Ready — press ▶ to start the first queued song' : 'Ready — press ▶ to start Deck A' : 'Loading…';
  setText('mix-status', status);
  setText('dj-now', player?.now.length && running ? player.now.map(titleOf).join(' + ') : 'Nothing');
  setText('dj-next-title', player?.next ? titleOf(player.next) : 'Nothing scheduled');
  setText('dj-requested', `${requestedState}${control?.requested.genreId ? ` · ${control.requested.genreId}` : ''}${hold ? ' · held' : ''}`);
  // queue
  const queue = control?.queue ?? [], list = $('dj-queue');
  const key = queue.map(e => `${e.commandId}:${e.trackId}`).join('|');
  if (key !== lastQueueKey || !list.childElementCount) {
    lastQueueKey = key; list.replaceChildren();
    if (!queue.length) list.append(make('li', {className: 'empty', textContent: isSet
      ? 'Nothing queued. Add songs from the set below, or press “Queue the whole set”.' : 'Nothing queued. Queue a deck, or press Mix to next.'}));
    for (const [i, entry] of queue.entries()) {
      const row = make('li', {}, make('span', {textContent: `${i + 1}. ${titleOf(entry.trackId)}`}));
      if (isSet) {
        for (const [label, delta] of [['▲', -1], ['▼', 1]] as const) {
          const to = moveTarget(i, delta, queue.length);
          const move = button(label, () => { if (to !== null) void send({type: 'reorderQueue', queueCommandId: entry.commandId, toIndex: to}); },
            'chip', `Move ${titleOf(entry.trackId)} ${delta < 0 ? 'up' : 'down'}`);
          move.disabled = to === null;
          row.append(move);
        }
      }
      row.append(button('Remove', () => { void send({type: 'cancelQueue', queueCommandId: entry.commandId}); }, 'chip', `Remove ${titleOf(entry.trackId)} from the queue`));
      list.append(row);
    }
  }
  if (isSet) {
    renderSet();
    const upcoming = (control?.queue ?? []).flatMap(q => loaded?.pack.assets.filter(a => a.id === q.trackId) ?? []);
    setDeckControls?.render(upcoming);
    performControls?.render();
    reorderPanel?.render();
  }
}

// ---------- S18 set mode ----------
let nextBars: NextBars = 4;
let autoOn = false, autoBars: AutoBars = 32, loopSet = false;
let autoHandled: string | null = null, autoBusy = false, autoNote = '';
/** The last handover plan, kept after the player settles so the booth can still show it. */
let lastSetMix = '';
/**
 * The transition that most recently FINISHED playing (player.transition === 'complete'), with the
 * pre-check summary shown for it. Ratings from the PC panel and the phone attach to this plan only.
 */
interface CompletedTransition {readonly plan: TransitionPlanRecord; readonly measured: FeedbackMeasured | null; readonly info: TransitionInfo | null; readonly sources?: PairSourceStamp}
let lastCompleted: CompletedTransition | null = null;
let feedbackStore: FeedbackStore | null = null;
/** Engine increment 6: the learner's prior snapshot, read from the PC file through the relay (defaults without one). */
let priorsStore: PriorsStore | null = null;
/** EMF-S23: pinned handovers (PC file through the relay), blind A/B choices and the queue reorder suggestion. */
let pinStore: TransitionPinStore | null = null;
let abStore: AbChoiceStore | null = null;
let reorderPanel: QueueReorderPanel | null = null;
const pinWording = (o: PinSaveOutcome): string => o === 'saved' ? 'Saved on the PC.' : o === 'queued' ? 'Saved here; the PC copy follows when the relay answers.' : 'Saved in this browser only (no relay).';
const abWording = (o: AbSaveOutcome): string => o === 'saved' ? 'Choice saved on the PC; learning was updated.' : o === 'queued' ? 'Choice kept here; it is sent when the relay answers.' : 'Choice kept in this browser only (no relay).';
/** DJ booth settings (set page only): the store holds them, the card edits them, `applySettings` hands them to the player. */
let settingsStore: DjSettingsStore | null = null;
let settingsCard: SettingsCard | null = null;
/** Song dossiers: songs are analysed before play by a background scheduler (web/studio-dossiers.ts). */
let dossiers: StudioDossiers | null = null;
const setNextBars = $<HTMLSelectElement>('set-next-bars'), setAutoBars = $<HTMLSelectElement>('set-auto-bars');
const setLoop = $<HTMLInputElement>('set-loop'), setAuto = $<HTMLButtonElement>('set-auto');
setNextBars.addEventListener('change', () => {
  const value = Number(setNextBars.value);
  nextBars = (NEXT_BARS as readonly number[]).includes(value) ? value as NextBars : 4;
});
setAutoBars.addEventListener('change', () => {
  const value = Number(setAutoBars.value);
  autoBars = (AUTO_BARS as readonly number[]).includes(value) ? value as AutoBars : 32;
});
setLoop.addEventListener('change', () => { loopSet = setLoop.checked; });
function setAutoEnabled(enabled: boolean): void {
  autoOn = enabled; autoNote = '';
  // Turning Auto on acts on the playing song once, counted from where it came in.
  if (enabled) autoHandled = null;
  renderSet();
}
setAuto.addEventListener('click', () => { setAutoEnabled(!autoOn); });
/** Queue every set song in catalogue order, starting after `current` and skipping it. */
async function queueWholeSet(current: string | null): Promise<void> {
  const playable = sourcesActive ? playablePoolIds() : null;
  const songs = loaded?.pack.assets.filter(a => a.source_kind === 'recording' && (!playable || playable.has(a.id))).map(a => a.id) ?? [];
  const at = current === null ? -1 : songs.indexOf(current);
  const ordered = [...songs.slice(at + 1), ...songs.slice(0, Math.max(0, at))].filter(id => id !== current);
  for (const id of ordered) await send({type: 'queueTrack', trackId: id});
}
$('set-requeue').addEventListener('click', () => {
  const player = dj?.snapshot().player;
  void queueWholeSet(player && ACTIVE.includes(player.state) ? player.now.at(-1) ?? null : null);
});
const songEntries = new SongEntries();
function voiceKey(): string | null {
  const player = dj?.snapshot().player;
  if (!player) return null;
  return songEntries.observe(player.voices.map(v => v.source.id), ACTIVE.includes(player.state));
}
/** Auto step, called from the snapshot tick (no timers schedule music). */
function runAuto(): void {
  if (!isSet || !dj || autoBusy) return;
  const snap = dj.snapshot();
  const decision = autoDecision({enabled: autoOn, loop: loopSet, playerState: snap.player.state, transition: snap.player.transition,
    armed: dj.nextArmed, pending: snap.pending !== null, voiceKey: voiceKey(), handledKey: autoHandled, queueLength: snap.control.queue.length});
  if (decision.kind === 'requeue') {
    autoBusy = true; autoNote = decision.reason;
    void queueWholeSet(snap.player.now.at(-1) ?? null).finally(() => { autoBusy = false; });
  } else if (decision.kind === 'next') {
    autoBusy = true; autoHandled = decision.voiceKey; autoNote = '';
    const controller = dj;
    // Auto is the owner's armed repeat of Next: the request is still a manual-source nextSong.
    controller.setSetBoundary({bars: autoBars, anchor: 'entry'});
    void send({type: 'nextSong'}).finally(() => {
      autoBusy = false;
      const result = controller.snapshot().last;
      autoNote = result && result.execution.status !== 'scheduled' && result.execution.status !== 'completed'
        ? `Auto could not schedule this step: ${result.execution.reason} Press Next to try again.` : '';
    });
  } else if (decision.kind === 'finish') autoNote = decision.reason;
}
/**
 * EMF-S24 autonomous performer step (snapshot tick and Hold). Until the booth setting is first turned on nothing is created
 * and nothing is called, so the DJ's output is exactly what it was. Once created, every tick hands the performer a fresh
 * snapshot; with the setting off, Auto off, Hold or FX off it only withdraws intents not yet audible.
 */
let performer: AutonomousPerformer | null = null;
let autonomousOn = false;
let performerPlanNow: PerformerPlan | null = null, performerPlanKey: string | null = null, performerPlanBusy = false;
function runPerformer(): void {
  if (!isSet) return;
  const controller = dj, player = djPlayer;
  if (!controller || !player || (!autonomousOn && !performer)) { setText('set-autonomous-status', performerStatus(performer, autonomousOn, autoOn)); return; }
  performer ??= new AutonomousPerformer({seed: 1});
  const ctx = controller.intentContext(), clock = player.performerClock();
  const toId = controller.snapshot().control.queue[0]?.trackId ?? null;
  const key = clock && toId ? `${clock.assetId}>${toId}` : null;
  if (autonomousOn && autoOn && key && key !== performerPlanKey && !performerPlanBusy) {
    performerPlanBusy = true;
    void player.performerOpportunities(toId!).then(view => { performerPlanNow = view ? performerPlan(view) : null; }, () => { performerPlanNow = null; })
      .finally(() => { performerPlanKey = key; performerPlanBusy = false; });
  }
  const manual = Object.values(ctx.owners).includes('you') || ctx.moves?.a === 'you' || ctx.moves?.b === 'you';
  performer.tick({frame: ctx.frame, enabled: autonomousOn, auto: autoOn, hold: ctx.hold, fxOff: ctx.fxOff, manual, handover: ctx.handover ?? 'none',
    deck: clock ? {side: clock.side, assetId: clock.assetId, nextBarFrame: clock.nextBarFrame, nextBarSeconds: clock.nextBarSeconds,
      barSeconds: clock.barSeconds, songSeconds: clock.songSeconds, measured: clock.measured} : null,
    plan: performerPlanNow && clock && performerPlanNow.fromAssetId === clock.assetId && performerPlanKey === key ? performerPlanNow : null}, controller);
  setText('set-autonomous-status', performerStatus(performer, autonomousOn, autoOn));
}
function ratingOfAsset(id: string): string {
  const index = ratedCatalog?.set?.asset_ids.indexOf(id) ?? -1;
  const takeId = index >= 0 ? ratedCatalog?.set?.take_ids[index] : undefined;
  return ratedCatalog?.takes.find(t => t.id === takeId)?.rating ?? '';
}
// ---------- DJ song sources: the pool from the relay, ratings from the booth, queue refresh ----------
let sourcesStore: DjSourcesStore | null = null;
let sourcesCard: SourcesCard | null = null;
let poolBusy = false, poolPending = false, purging = false;
/** Every song the pool has shown, kept so a rating-as-played can still be stamped after a song was disliked or unticked. */
const songMemory = new Map<string, PoolSong>();
const poolSong = (id: string): PoolSong | undefined => sourcesStore?.view?.songs.find(s => s.assetId === id);
function playablePoolIds(): Set<string> | null {
  const view = sourcesStore?.view;
  return view && view.pool.ok ? new Set(view.songs.map(s => s.assetId)) : null;
}
const relayFetch: typeof fetch = (input, init) => fetch(input, {...init, headers: {...(init?.headers as Record<string, string> | undefined), 'X-Relay-Token': phoneToken ?? ''},
  mode: 'cors', credentials: 'omit'});
const loadedKey = (): string => (loaded?.pack.assets ?? []).map(a => a.id).sort().join(',');
const viewKey = (): string => (sourcesStore?.view?.songs ?? []).map(s => s.assetId).sort().join(',');
function pairStamp(plan: TransitionPlanRecord): PairSourceStamp | undefined {
  const from = songMemory.get(plan.from.id), to = songMemory.get(plan.to.id);
  return from && to ? {from: stampOfSong(from), to: stampOfSong(to)} : undefined;
}
const songRater: SongRater | undefined = sourcesActive ? {
  text: id => { const song = poolSong(id); return song ? songSourceText(song) : ''; },
  current: id => poolSong(id)?.rating ?? 'unrated',
  rate: (id, action) => {
    void sourcesStore?.rate(id, action).then(ok => {
      sourcesCard?.say(ok ? '' : sourcesStore?.lastProblem ?? '');
      if (ok && action === 'dislike') void purgeQueue();
    });
  },
} : undefined;
const setSongList = isSet ? new SetSongList($('set-songs'), setAnalyses!, () => djPlayer,
  id => { void send({type: 'queueTrack', trackId: id}); }, sourcesActive ? () => '' : ratingOfAsset, songRater) : null;
/** A disliked or unticked song still waiting in the queue is removed at once; the song that is playing is left alone. */
async function purgeQueue(): Promise<void> {
  if (purging || !dj) return;
  purging = true;
  try {
    for (let guard = 0; guard < 200; guard++) {
      const allowed = playablePoolIds();
      const stale = allowed ? dj?.snapshot().control.queue.find(entry => !allowed.has(entry.trackId)) : undefined;
      if (!stale) break;
      await send({type: 'cancelQueue', queueCommandId: stale.commandId});
      if (dj?.snapshot().control.queue.some(entry => entry.commandId === stale.commandId)) break;
    }
  } finally { purging = false; }
}
/** Loads the relay's current virtual pack as the Studio's pool and rebuilds the queue (only ever called when idle). */
async function loadPool(): Promise<void> {
  const view = sourcesStore?.view;
  if (!view?.pool.ok) throw new Error(view?.pool.message ?? 'No playable songs yet.');
  const next = await loadBrowserPack(new URL(`${phoneRelay}/api/dj/sources/pack/manifest.json`), true, relayFetch, {allowUnreviewed: true, set: true});
  const old = dj; dj = null; djPlayer = null; lastQueueKey = ''; autoHandled = null;
  void old?.dispose().catch(() => undefined);
  loaded = next;
  getDj();
  await queueWholeSet(null);
  const songs = next.pack.assets.filter(a => a.source_kind === 'recording');
  setText('global-status', `Song sources: ${songs.length} songs · requested or placeholder BPMs, the DJ measures the real grid · unreviewed, local only · listening untested`);
  renderTracks(); preparePlan(); renderPhoneStream(); renderDj();
}
/** Reloads the pool when the songs changed: at once if idle (or the first load), otherwise on the Apply button. */
async function reconcilePool(force = false): Promise<void> {
  const view = sourcesStore?.view;
  if (!view || poolBusy || !view.pool.ok) { renderPoolNote(); return; }
  poolPending = loadedKey() !== viewKey();
  if (!poolPending) { renderPoolNote(); return; }
  const state = dj?.snapshot().player.state;
  const idle = !state || ['idle', 'ended', 'closed'].includes(state);
  // While Music Studio songs are still being fetched, wait for the scan to finish (the first load never waits).
  if (loaded !== null && view.pool.scanning && !force) { renderPoolNote(); return; }
  if (!idle && !force) { renderPoolNote(); return; }
  poolBusy = true;
  try {
    if (!idle) await send({type: 'transport', action: 'stop'});
    await loadPool();
    poolPending = loadedKey() !== viewKey();
  } catch (error) { djError.textContent = message(error); }
  finally { poolBusy = false; renderPoolNote(); renderSet(); }
}
function renderPoolNote(): void {
  const row = document.getElementById('set-sources-apply');
  if (!row) return;
  const show = sourcesActive && poolPending && !poolBusy && (sourcesStore?.view?.pool.ok ?? false);
  if (row.hidden === show) row.hidden = !show;
}
function onSourcesChanged(): void {
  const store = sourcesStore, view = store?.view ?? null;
  if (view) for (const song of view.songs) songMemory.set(song.assetId, song);
  sourcesCard?.render(view, store?.ticks() ?? {}, store?.lastProblem ?? '');
  if (!view) return;
  void purgeQueue();
  void reconcilePool();
  renderSet();
}
// ---------- S21 transition readout, seeded explore, and ratings of the LAST completed handover (no learner) ----------
let shownPlan: TransitionPlanRecord | null = null;
type DjPlayerSnapshot = PlayerSnapshot;
function measuredOf(player: DjPlayerSnapshot | undefined): FeedbackMeasured | null {
  const precheck = player?.mix?.precheck;
  if (!precheck) return null;
  return {status: precheck.status, reason: precheck.reason, fallbackAfterFailedChecks: player?.mix?.fallbackAfterFailedPrecheck?.failedChecks ?? null};
}
/**
 * Records the plan once its handover has finished playing; a newly planned one never replaces it early.
 * The player reports `complete` only for an instant before it settles (plan and mix are then cleared), so a
 * plan seen while mixing is remembered and promoted when it completes or is replaced/cleared while still playing.
 * A plan cancelled before it started mixing, or one cut short by Stop, is never promoted.
 */
let mixingPlan: CompletedTransition | null = null;
function noteCompleted(player: DjPlayerSnapshot | undefined): void {
  const summary = player?.mix?.summary, plan = summary?.set?.transition;
  const current: CompletedTransition | null = player && summary && plan
    ? {plan, measured: measuredOf(player), info: phoneTransition(summary, player.mix?.fallbackAfterFailedPrecheck), ...(pairStamp(plan) ? {sources: pairStamp(plan)!} : {})} : null;
  const promote = (entry: CompletedTransition): void => { if (lastCompleted?.plan.id !== entry.plan.id) lastCompleted = entry; };
  if (player && current && player.transition === 'complete') { promote(current); mixingPlan = null; return; }
  if (player && current && player.transition === 'mixing') {
    if (!mixingPlan || mixingPlan.plan.id !== current.plan.id || current.measured) mixingPlan = current;
    return;
  }
  if (mixingPlan && (!current || current.plan.id !== mixingPlan.plan.id)) {
    if (player?.state === 'playing') promote(mixingPlan);
    mixingPlan = null;
  }
}
function lastCompletedLabel(): string {
  if (!lastCompleted) return '';
  const {plan, info} = lastCompleted;
  return `${titleOf(plan.from.id)} → ${titleOf(plan.to.id)} (${info?.recipe ?? plan.recipe}, plan ${plan.id})`;
}
/** The handover card's "last" entry for the phone, with its rating and whether it is saved on the PC. */
function lastTransitionForPhone(): TransitionInfo | null {
  if (!lastCompleted?.info) return null;
  const rated = feedbackStore?.get(lastCompleted.plan.id);
  return {...lastCompleted.info, planId: lastCompleted.plan.id,
    ...(rated ? {rated: rated.rating, ...(feedbackStore!.isSaved(lastCompleted.plan.id) ? {ratedSaved: true} : {})} : {})};
}
function savedWording(outcome: 'saved' | 'queued' | 'local'): string {
  return outcome === 'saved' ? 'Saved on the PC.' : outcome === 'queued' ? 'Queued: the relay has not accepted it yet; it will be retried.'
    : 'Saved in this browser only (no relay connected); a throwaway browser profile loses it.';
}
/** The one code path for both the PC panel and the phone's `rate` command. */
function rateLast(rating: FeedbackRating, tags: readonly string[], note: string, device: FeedbackDevice, expectPlanId?: string):
  {readonly ok: boolean; readonly message: string; readonly done: Promise<string>} {
  noteCompleted(dj?.snapshot().player);
  const refuse = (message: string) => ({ok: false, message, done: Promise.resolve(message)});
  if (!feedbackStore) return refuse('ignored: rating needs the Studio set page');
  if (!lastCompleted) return refuse('refused: no handover has finished yet, so there is nothing to rate');
  if (expectPlanId && expectPlanId !== lastCompleted.plan.id) {
    return refuse(`refused: the last handover changed to ${lastCompleted.plan.id} since you looked; check it and rate again`);
  }
  const target = lastCompleted, label = lastCompletedLabel();
  let entry;
  try { entry = makeTransitionFeedback({plan: target.plan, rating, tags, note, device, at: new Date().toISOString(), measured: target.measured,
    ...(target.sources ? {sources: target.sources} : {})}); }
  catch (error) { return refuse(`refused: ${error instanceof Error ? error.message : String(error)}`); }
  const done = feedbackStore.rate(entry).then(outcome => { void priorsStore?.refresh(); return `Rated "${rating}": ${label}. ${savedWording(outcome)}`; },
    error => `Not saved: ${error instanceof Error ? error.message : String(error)}`).finally(() => { renderSet(); });
  return {ok: true, message: `rated ${rating}: ${label}`, done};
}
const exploreBox = isSet ? $<HTMLInputElement>('set-explore') : null, exploreSeed = isSet ? $<HTMLInputElement>('set-explore-seed') : null;
function applyExplore(): void {
  if (!exploreBox || !exploreSeed) return;
  const seed = Math.max(0, Math.min(2 ** 31 - 1, Math.floor(Number(exploreSeed.value) || 0)));
  exploreSeed.value = String(seed);
  try { getDj(); djPlayer?.setTransitionExplore(exploreBox.checked ? seed : null); }
  catch (error) { setText('set-why-rating', error instanceof Error ? error.message : String(error)); }
}
const pairSearchSelect = isSet ? $<HTMLSelectElement>('set-pair-search-mode') : null;
function settingsStatusText(): string {
  const store = settingsStore;
  if (!store) return '';
  const where = !store.relayReady ? 'Saved in this browser only (no PC relay).' : store.isSaved ? 'Saved on the PC.'
    : store.pending ? 'Not saved on the PC yet; it will retry.' : 'Waiting for the PC.';
  return `${where}${urlPairSearch ? ` The ?pairsearch=${urlPairSearch} URL flag overrides pair search for this page load.` : ''}${store.lastProblem ? ` ${store.lastProblem}` : ''}`;
}
/** Hands the current booth settings to the player and keeps every mirror control in step. Safe to call at any time. */
function applySettings(): void {
  const store = settingsStore;
  if (!isSet || !store) return;
  const settings = store.get(), effective = resolveDjSettings(settings, urlPairSearch);
  pairSearchMode = effective.pairSearch;
  autonomousOn = effective.autonomousPerformance;
  settingsCard?.render(settings);
  settingsCard?.say(settingsStatusText());
  if (pairSearchSelect && pairSearchSelect.value !== effective.pairSearch) pairSearchSelect.value = effective.pairSearch;
  if (exploreBox && exploreBox.checked !== effective.explore.enabled) exploreBox.checked = effective.explore.enabled;
  if (!djPlayer) return;
  try { djPlayer.setDjSettings(settings, urlPairSearch); djPlayer.setTransitionPriors(priorsStore?.get() ?? null); djPlayer.setTransitionPins(pinStore?.lookup ?? null); applyExplore(); }
  catch (error) { djError.textContent = error instanceof Error ? error.message : String(error); }
}
function patchSettings(patch: Record<string, unknown>): void {
  if (!settingsStore) return;
  void settingsStore.update(patch).catch(error => { settingsCard?.say(`Refused: ${error instanceof Error ? error.message : String(error)}`); });
}
pairSearchSelect?.addEventListener('change', () => patchSettings({pairSearch: {mode: 'manual', value: pairSearchSelect.value}}));
// The old quick box is a mirror of the Explore setting: unticking pins Explore to off; ticking it again hands it back to the DJ.
exploreBox?.addEventListener('change', () => {
  const current = settingsStore?.get().explore;
  if (!exploreBox.checked) patchSettings({explore: {mode: 'manual', value: 'off'}});
  else if (current?.mode === 'manual' && current.value === 'off') patchSettings({explore: {mode: 'dj'}});
  else applyExplore();
});
exploreSeed?.addEventListener('change', applyExplore);
// Explore is on by default (studio.html); a fresh seed per page load gives a new but logged and replayable sequence.
if (exploreSeed && exploreSeed.dataset.fresh === 'true') exploreSeed.value = String(Math.floor(Date.now() / 1000) % 2 ** 31);
const selectedTags = new Set<FeedbackTag>();
const rateNote = isSet ? $<HTMLInputElement>('set-rate-note') : null;
if (isSet) {
  const tagBox = $('set-rate-tags');
  for (const tag of FEEDBACK_TAGS) {
    const chip = document.createElement('button');
    chip.type = 'button'; chip.className = 'chip'; chip.textContent = FEEDBACK_TAG_LABELS[tag]; chip.dataset.tag = tag;
    chip.setAttribute('aria-pressed', 'false');
    chip.addEventListener('click', () => {
      if (selectedTags.has(tag)) selectedTags.delete(tag); else selectedTags.add(tag);
      chip.setAttribute('aria-pressed', String(selectedTags.has(tag)));
    });
    tagBox.append(chip);
  }
}
if (isSet) for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('#set-why [data-rate]'))) {
  button.addEventListener('click', () => {
    const rating = button.dataset.rate;
    if (!isFeedbackRating(rating)) return;
    const result = rateLast(rating, [...selectedTags], rateNote?.value ?? '', 'pc');
    setText('set-why-rating', result.ok ? 'Saving…' : result.message);
    if (!result.ok) return;
    selectedTags.clear(); if (rateNote) rateNote.value = '';
    for (const chip of Array.from(document.querySelectorAll<HTMLButtonElement>('#set-rate-tags [data-tag]'))) chip.setAttribute('aria-pressed', 'false');
    void result.done.then(message => { setText('set-why-rating', message); });
  });
}
if (isSet) $('set-ratings-export').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify({version: 'em.transition-feedback-log.v1', entries: feedbackStore?.all() ?? []}, null, 2)], {type: 'application/json'});
  const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = 'transition-feedback.json';
  link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
function renderWhy(summary: NonNullable<ReturnType<typeof transitionReadout>> | null): void {
  if (!isSet || !summary) return;
  setText('set-why-recipe', summary.recipe); setText('set-why-choreo', summary.choreography);
  setText('set-why-entry', `${summary.entry} · ${summary.structure}${summary.tried ? ` · ${summary.tried}` : ''}`); setText('set-why-mode', summary.mode + (summary.planId ? ` · plan ${summary.planId}` : ''));
  // DJ booth settings active when this handover was planned (the id is stable: the same settings always give the same id).
  const stamp = shownPlan?.settings;
  setText('set-why-settings', stamp ? `${stamp.id} · ${summarizeSnapshot(stamp.snapshot, stamp.urlPairSearch)}${stamp.allowListOverridden ? ' · allow-list overridden' : ''}` : 'not recorded');
  const reasons = [...summary.why, ...(stamp ? describeSnapshot(stamp.snapshot, stamp.urlPairSearch).map(line => `Booth setting - ${line}`) : [])];
  const list = $('set-why-reasons'); list.replaceChildren(...reasons.map(reason => {
    const item = document.createElement('li'); item.textContent = reason; return item;
  }));
}
function renderSet(): void {
  const snap = dj?.snapshot(), player = snap?.player;
  const summary = player?.mix?.summary;
  if (summary?.set) lastSetMix = describeSetMix(summary) + (player?.mix?.precheck ? ' · ' + (player.mix.fallbackAfterFailedPrecheck
    ? `fallback after ${player.mix.fallbackAfterFailedPrecheck.failedChecks} failed pre-check(s); the cut itself: ` : '') + precheckLabel(player.mix.precheck) : '');
  noteCompleted(player);
  {
    const rated = lastCompleted ? feedbackStore?.get(lastCompleted.plan.id) : undefined;
    setText('set-rate-which', lastCompleted
      ? `Rating applies to the last handover that finished: ${lastCompletedLabel()}.${rated ? ` Current rating: ${FEEDBACK_RATING_LABELS[rated.rating]} (${feedbackStore!.isSaved(lastCompleted.plan.id) ? 'saved on the PC' : feedbackStore!.relayReady ? 'queued' : 'this browser only'}).` : ''}`
      : 'Rate the last handover that finished playing. None has finished yet.');
  }
  if (summary?.set && summary.set.transition?.id !== shownPlan?.id) { shownPlan = summary.set.transition ?? null; renderWhy(transitionReadout(summary)); }
  // Pair search: keep the background table aimed at the queue head (idempotent; cancelled/restarted when it changes).
  if (djPlayer && snap) {
    djPlayer.preparePair(snap.control.queue[0]?.trackId ?? null);
    setText('set-pair-search', djPlayer.pairSearchReadiness().text);
  }
  setText('set-mix', player?.mix?.phase === 'preparing' ? player.mix.reason
    : player?.mix?.phase === 'unavailable' ? `No handover: ${player.mix.reason}`
    : lastSetMix ? `${summary?.set ? 'Planned' : 'Last handover'}: ${lastSetMix}` : 'No handover planned yet.');
  setAuto.setAttribute('aria-pressed', String(autoOn)); setText('set-auto', autoOn ? 'Auto: on' : 'Auto: off');
  setText('set-auto-status', autoOn ? `Auto on: moves to the next queued song ${autoBars} bars after each song came in${loopSet ? ', looping the set' : ', then stops at the end of the set'}.${autoNote ? ` ${autoNote}` : ''}`
    : autoNote || 'Auto is off. When on, it moves to the next queued song every N bars from where each song came in, then stops at the end of the set (or loops).');
  const songs = loaded?.pack.assets.filter(a => a.source_kind === 'recording') ?? [];
  setSongList?.render(songs);
  auditionPanel?.renderSongs(songs);
}

// ---------- phone (S17 relay, Studio set page) ----------
const phoneButton = $<HTMLButtonElement>('phone-stream'), phoneBackground = $<HTMLInputElement>('phone-background');
if (isSet) {
  feedbackStore = new FeedbackStore({relay: phoneToken ? phoneRelay : null, token: phoneToken, onChange: () => { renderSet(); }});
  const store = feedbackStore;
  // DJ booth settings: browser cache plus the PC file through the relay (the phone edits the same file); newest change wins.
  settingsStore = new DjSettingsStore({endpoint: phoneToken ? `${phoneRelay}/api/dj/settings` : null, token: phoneToken, onChange: () => { applySettings(); }});
  settingsCard = new SettingsCard($('set-booth-card'), {patch: patchSettings, reset: () => { void settingsStore?.reset(); }}, 'booth');
  applySettings();
  void settingsStore.sync();
  setInterval(() => { void settingsStore?.tick(); }, 3000);
  // The relay rebuilds the snapshot after each rating; the player picks up a new one at its next handover.
  priorsStore = new PriorsStore({endpoint: phoneToken ? `${phoneRelay}/api/dj/priors` : null, token: phoneToken,
    onChange: snapshot => { try { djPlayer?.setTransitionPriors(snapshot); } catch { /* the next applySettings retries */ } }});
  void priorsStore.refresh();
  setInterval(() => { if (!document.hidden) void priorsStore?.refresh(); }, 15_000);
  if (sourcesActive) {
    sourcesStore = new DjSourcesStore({endpoint: `${phoneRelay}/api/dj/sources`, token: phoneToken, onChange: onSourcesChanged});
    const sourcesChanged = (ok: boolean): void => { if (!ok) onSourcesChanged(); };
    sourcesCard = new SourcesCard($('set-sources-card'), {
      tick: (id, on) => { void sourcesStore?.setTick(id, on).then(sourcesChanged); },
      addFolder: path => { void sourcesStore?.addFolder(path).then(ok => { if (ok) sourcesCard?.clearPath(); sourcesChanged(ok); }); },
      removeFolder: id => { void sourcesStore?.removeFolder(id).then(sourcesChanged); },
      rescan: () => { void sourcesStore?.rescan().then(sourcesChanged); },
      rate: (id, action) => { void sourcesStore?.rate(id, action).then(ok => { sourcesChanged(ok); if (ok && action === 'dislike') void purgeQueue(); }); },
    }, 'src', {admin: true, songs: false});
    $('set-sources').hidden = false;
    $('set-sources-apply-btn').addEventListener('click', () => { void reconcilePool(true); });
    setInterval(() => { if (!document.hidden) void sourcesStore?.refresh(); }, 3000);
  }
  // The PC file is the source of truth: send anything queued, then read the file back; retry queued ratings every 15 s.
  void store.flush().then(() => store.sync());
  dossiers = new StudioDossiers({loaded: () => loaded, player: () => djPlayer, dj: () => dj, cache: setAnalyses!, relay: phoneRelay, token: phoneToken,
    onChange: () => { setText('set-analysis', dossiers?.text() ?? ''); }});
  setInterval(() => { void dossiers?.store.flush(); }, 30_000);
  setInterval(() => { void store.tick(); }, 15_000);
  // S22 increment 1: performance row. The grid nudge is saved per song through the hot cue store (PC file via the relay).
  const cues = new HotCueStore({endpoint: phoneToken ? `${phoneRelay}/api/dj/cues` : null, token: phoneToken});
  void cues.sync();
  performControls = new PerformControls({host: $('set-perform-card'), player: () => djPlayer, store: cues,
    send: action => send({type: 'perform', action}),
    dossierGrid: async asset => dossierGridHint(await dossiers?.store.lookup(identityOfAsset(asset)).catch(() => null) ?? null)});
  $('set-perform').hidden = false;
  // EMF-S23: pins (PC file through the relay, newest change per pair wins) and blind A/B choices (append-only on the PC).
  pinStore = new TransitionPinStore({endpoint: phoneToken ? `${phoneRelay}/api/dj/pins` : null, token: phoneToken, onChange: () => { applySettings(); }});
  void pinStore.sync();
  setInterval(() => { if (!document.hidden) void pinStore?.tick(); }, 5000);
  abStore = new AbChoiceStore({endpoint: phoneToken ? `${phoneRelay}/api/dj/ab` : null, token: phoneToken, onSaved: () => { void priorsStore?.refresh(); }});
  void abStore.flush();
  setInterval(() => { void abStore?.tick(); }, 15_000);
  const pins = pinStore, abChoices = abStore;
  // Engine increment 8: audition panel. Reads the set and the booth settings; rates through the same feedback store.
  auditionPanel = new AuditionPanel({host: $('set-audition-card'), loaded: () => loaded, cache: setAnalyses!, runtime: browserMixPreparation,
    precheck: browserMixPrecheck, liveBusy: djActive,
    currentPair: () => { const s = dj?.snapshot(); return {from: s?.player.now[0] ?? null, to: s?.control.queue[0]?.trackId ?? null}; },
    booth: () => {
      const settings = settingsStore?.get();
      return settings ? {settings: transitionSettingsOf(resolveDjSettings(settings, urlPairSearch)), stamp: settingsStamp(settings, urlPairSearch)} : null;
    },
    priors: () => priorsStore?.get() ?? null,
    claimOutput: async () => { await takeOver('audition'); await acquireOwnership(); },
    outputReleased: () => { if (!djActive() && !samplerActive() && !previewing) releaseOwnership(); },
    rate: entry => store.rate(entry).then(outcome => { void priorsStore?.refresh(); return savedWording(outcome); }),
    volume: () => muted ? 0 : Number(volume.value), titleOf,
    pins: {get: (a, b) => pins.get(a, b), pin: (a, b, spec, rate) => pins.pin(a, b, spec, rate).then(pinWording),
      unpin: (a, b) => pins.unpin(a, b).then(pinWording)},
    recordAb: record => abChoices.record(record).then(abWording)});
  // EMF-S23: queue reorder suggestion (read only until the owner presses Apply; Apply uses the manual reorder path).
  reorderPanel = new QueueReorderPanel({host: $('set-reorder-card'), loaded: () => loaded, cache: setAnalyses!, runtime: browserMixPreparation,
    sampleRate: () => djPlayer?.snapshot().sampleRate ?? 48_000,
    booth: () => { const settings = settingsStore?.get(); return settings ? transitionSettingsOf(resolveDjSettings(settings, urlPairSearch)) : null; },
    state: () => {
      const snap = dj?.snapshot();
      if (!snap) return {queue: [], playingId: null, headFixed: false, hold: false};
      const transition = snap.player.transition as string | null;
      return {queue: snap.control.queue, playingId: snap.player.now.at(-1) ?? null, hold: snap.control.requested.hold,
        headFixed: !!dj?.nextArmed || snap.pending !== null || transition === 'scheduled' || transition === 'mixing' || snap.player.mix?.phase === 'preparing'};
    },
    apply: async (steps, expected) => {
      for (const step of steps) {
        if (!dj || dj.snapshot().control.requested.hold) return 'Stopped: Hold was turned on; the rest of the queue was left as it is.';
        await send({type: 'reorderQueue', queueCommandId: step.queueCommandId, toIndex: step.toIndex});
      }
      const now = dj?.snapshot().control.queue.map(e => e.commandId) ?? [];
      return now.join('|') === expected.join('|') ? `Applied: ${steps.length} move${steps.length === 1 ? '' : 's'} through the normal queue controls.`
        : 'Partly applied: the queue changed meanwhile. Check the queue.';
    },
    titleOf});
}
function runPhoneCommand(command: PhoneCommand): string {
  renderDj();
  const press = (id: string, label: string): string => {
    const target = $<HTMLButtonElement>(id);
    if (target.disabled) return `ignored: ${label} is not available now`;
    target.click(); return `pressed ${label}`;
  };
  switch (command.command) {
    case 'play': return press('dj-play', 'Play');
    case 'stop': return press('dj-stop', 'Stop');
    case 'next': return press('dj-next', 'Next');
    case 'hold': {
      const held = dj?.snapshot().control.requested.hold ?? false;
      if (command.enabled !== undefined && command.enabled === held) return `hold already ${held ? 'on' : 'off'}`;
      return press('dj-hold', 'Hold');
    }
    case 'handoff':
      return command.mode === 'mix' ? 'handoff already automatic mix' : 'ignored: a set uses automatic mix only';
    case 'set-next': {
      if (!isSet || !dj) return 'ignored: choosing the next song needs the Studio set page';
      const queue = dj.snapshot().control.queue;
      const at = queue.findIndex(entry => entry.trackId === command.songId);
      if (at < 0) return `refused: ${command.songId} is not in the queue`;
      if (at === 0) return `${titleOf(command.songId)} is already next`;
      dossiers?.promote(command.songId);
      // The same reorder the Studio queue uses; an armed Next re-targets and re-prepares for the new head.
      void send({type: 'reorderQueue', queueCommandId: queue[at]!.commandId, toIndex: 0});
      return `moved ${titleOf(command.songId)} to the front of the queue`;
    }
    case 'rate': return rateLast(command.rating, command.tags, command.note ?? '', 'phone', command.planId).message;
    case 'auto': {
      const want = command.enabled ?? !autoOn;
      if (want === autoOn) return `auto already ${autoOn ? 'on' : 'off'}`;
      setAutoEnabled(want); return `auto ${want ? 'on' : 'off'}`;
    }
    case 'fx-off': {
      // S22 increment 4: the phone may only turn the whole rack OFF, through the same manual perform path as Studio's
      // FX off button. It is never a toggle, so a repeated or late command can never turn effects back on.
      if (!isSet || !djPlayer) return 'ignored: FX off needs the Studio set page';
      const rack = djPlayer.snapshot().performance.rack;
      if (!rack || rack.status !== 'active') return 'ignored: the effect rack is not active';
      if (rack.fxOff) return 'FX already off';
      void send({type: 'perform', action: {kind: 'fx-off'}}).then(() => { renderDj(); });
      return 'FX off requested';
    }
  }
}
const gate = new AudioGate(() => djPlayer?.context.resume());
const phoneStream = isSet ? new PhoneStream({
  tapSource: () => { getDj(); if (!djPlayer) throw new Error('The player is not ready.'); return djPlayer; },
  run: runPhoneCommand,
  status: () => {
    renderDj();
    const text = (id: string): string => $(id).textContent ?? '';
    const snap = dj?.snapshot(), player = snap?.player, queue = snap?.control.queue ?? [];
    const playerState = player?.state ?? 'idle';
    // A remote Play that the autoplay policy is holding back is reported, not left as "loading".
    const needsClick = gate.observe(playerState, player?.contextState ?? djPlayer?.context.state ?? 'running');
    const summary = player?.mix?.summary ?? null;
    const info: TransitionInfo | null = summary?.set ? phoneTransition(summary, player?.mix?.fallbackAfterFailedPrecheck) : null;
    noteCompleted(player);
    const head = queue[0] ? titleOf(queue[0].trackId) : '';
    const nextStatus = !player?.next && !head ? ''
      : player?.mix?.phase === 'preparing' ? 'Preparing the handover…'
      : summary?.set && player?.transition !== 'complete' ? 'Ready — handover prepared'
      : player?.mix?.phase === 'unavailable' ? `No handover: ${player.mix.reason}`
      : autoOn ? 'Queued — Auto prepares it once this song is in' : 'Queued — prepared when you press Next';
    return {state: needsClick ? 'needs-click' : playerState, now: text('dj-now'), next: player?.next ? titleOf(player.next) : head || 'Nothing scheduled',
      detail: text('set-mix'),
      status: text('mix-status'), requested: text('dj-requested'), execution: text('dj-error'),
      hold: snap?.control.requested.hold ?? false, handoff: 'mix',
      canPlay: !$<HTMLButtonElement>('dj-play').disabled, canStop: !$<HTMLButtonElement>('dj-stop').disabled,
      canNext: !$<HTMLButtonElement>('dj-next').disabled, canHold: !$<HTMLButtonElement>('dj-hold').disabled,
      canHandoff: false, auto: autoOn, canAuto: !!loaded,
      queue: queue.slice(0, QUEUE_LIMIT).map(entry => ({id: entry.trackId, title: titleOf(entry.trackId)})),
      nextStatus, canSetNext: queue.length > 0, analysis: dossiers?.text() ?? '',
      transitionNext: info && player?.transition !== 'complete' ? info : null, transitionLast: lastTransitionForPhone(),
      ...phonePerformance(player?.performance)};
  },
}, phoneRelay, phoneToken, () => { renderPhoneStream(); }) : null;
const phoneAuto = phoneStream && phoneToken ? new PhoneAutoStart(phoneRelay, phoneToken, phoneStream, () => loaded !== null, () => { renderPhoneStream(); }) : null;
const phoneAutoBox = $<HTMLInputElement>('phone-auto');
phoneAutoBox.parentElement!.hidden = !phoneAuto;
if (phoneAuto) { phoneAutoBox.checked = phoneAuto.option; phoneAuto.begin(); }
phoneAutoBox.addEventListener('change', () => { phoneAuto?.setOption(phoneAutoBox.checked); });
function renderPhoneStream(): void {
  if (!phoneStream) return;
  const view = phoneStream.snapshot();
  if (!view.enabled) phoneAuto?.streamEnded();
  phoneButton.disabled = loaded === null;
  phoneButton.setAttribute('aria-pressed', String(view.enabled));
  phoneButton.textContent = view.enabled ? 'Stream to phone: on' : 'Stream to phone: off';
  setText('phone-stream-state', view.enabled
    ? `relay ${view.relay} · control ${view.control} · recorder ${view.recorder} · ${view.chunksSent} chunks sent (${Math.round(view.bytesSent / 1024)} KiB) · session ${view.sessions}${view.commands ? ` · ${view.commands} phone commands` : ''}`
    : 'Off');
  setText('phone-stream-auto', view.enabled && phoneAuto?.startedAutomatically ? 'Phone connected - streaming started automatically' : '');
  if (view.lastCommand) setText('phone-stream-detail', `Last phone command ${view.lastCommand}`);
  setText('phone-stream-error', view.error);
}
phoneButton.addEventListener('click', () => {
  if (!phoneStream) return;
  if (phoneStream.enabled) phoneStream.stop(); else phoneStream.start();
  phoneAuto?.ownerToggled(phoneStream.enabled);
  renderPhoneStream();
});

// ---------- pattern sampler ----------
const seedInput = $<HTMLInputElement>('seed');
let samplerState: S01PhraseState = 'explore';
let plan: ProceduralPlan | null = null, activePlan: ProceduralPlan | null = null;
const samplerError = $('sampler-error');
/** A one-off note (saved, opened) shown while stopped until the selection or transport changes. */
let samplerNote = '';
function preparePlan(): void {
  plan = null; samplerError.textContent = ''; samplerNote = '';
  if (!loaded) return;
  if (!loaded.pack.recipes.length) { renderSampler(); return; }
  try {
    if (!/^\d{1,10}$/.test(seedInput.value) || Number(seedInput.value) > 0xffffffff) throw new Error('Seed must be a whole number from 0 to 4294967295.');
    const recipe = loaded.pack.recipes[0];
    if (!recipe) throw new Error('This pack has no pattern recipe.');
    plan = compilePhrase(loaded.pack, {recipe: {id: recipe.id, revision: recipe.revision}, seed: Number(seedInput.value), state: samplerState, allowFixtures: true});
  } catch (error) { samplerError.textContent = message(error); }
  renderSampler();
}
function setSamplerState(next: S01PhraseState): void { samplerState = next; preparePlan(); }
$('s-explore').addEventListener('click', () => setSamplerState('explore'));
$('s-drive').addEventListener('click', () => setSamplerState('drive'));
seedInput.addEventListener('input', preparePlan);
$('dice').addEventListener('click', () => { seedInput.value = String(crypto.getRandomValues(new Uint32Array(1))[0]); preparePlan(); });
function getSampler(): SmallPlayer {
  if (sampler) return sampler;
  if (!loaded) throw new Error('The pack is still loading.');
  const route = loaded.pack.routes[0];
  if (!route) throw new Error('This pack has no playable route.');
  const context = new AudioContext();
  try { sampler = new SmallPlayer(context, loaded, route.id); } catch (error) { void context.close().catch(() => undefined); throw error; }
  sampler.setVolume(Number(volume.value)); sampler.setMuted(muted);
  return sampler;
}
$('s-play').addEventListener('click', () => { void (async () => {
  if (!plan) return;
  samplerError.textContent = ''; samplerNote = '';
  const selected = plan;
  try {
    const owner = getSampler();
    if (owner.snapshot().state === 'paused') { await owner.resume(acquireOwnership()); return; }
    await takeOver('sampler');
    activePlan = selected;
    await owner.playProcedural(selected, acquireOwnership());
  } catch (error) { samplerError.textContent = message(error); }
  finally { renderSampler(); }
})(); });
$('s-stop').addEventListener('click', () => { sampler?.stop(); activePlan = null; renderSampler(); });
$('s-save').addEventListener('click', () => { void saveVibe(); });

const ROWS: {role: string; color: string}[] = [
  {role: 'harmony', color: '#a78bfa'}, {role: 'bass', color: '#f59e0b'}, {role: 'percussion', color: '#34d399'}, {role: 'drum', color: '#22d3ee'}];
function drawGrid(target: ProceduralPlan | null, progress: number | null): void {
  const canvas = $<HTMLCanvasElement>('grid'), ctx = canvas.getContext('2d'); if (!ctx) return;
  const w = canvas.width, h = canvas.height, left = 0, rowH = h / ROWS.length, steps = 128, cell = (w - left) / steps;
  ctx.clearRect(0, 0, w, h);
  for (let s = 0; s < steps; s++) {
    ctx.fillStyle = s % 16 === 0 ? '#232933' : s % 4 === 0 ? '#191d24' : '#141820';
    ctx.fillRect(left + s * cell, 0, 1, h);
  }
  for (let r = 1; r < ROWS.length; r++) { ctx.fillStyle = '#1d222a'; ctx.fillRect(0, r * rowH, w, 1); }
  if (target) {
    for (const event of target.events) {
      const row = ROWS.findIndex(x => x.role === event.role); if (row < 0) continue;
      const step = Math.round(event.atQuarters * 4);
      ctx.globalAlpha = 0.35 + 0.65 * Math.min(1, event.gain);
      ctx.fillStyle = ROWS[row]!.color;
      ctx.fillRect(left + step * cell + 1, row * rowH + 5, Math.max(2, cell * 2 - 2), rowH - 10);
    }
    ctx.globalAlpha = 1;
  }
  ctx.fillStyle = '#5b6370'; ctx.font = '10px system-ui';
  ROWS.forEach((x, r) => {
    const label = x.role.toUpperCase(); ctx.fillStyle = '#0d1014cc'; ctx.fillRect(2, r * rowH + 3, ctx.measureText(label).width + 6, 12);
    ctx.fillStyle = '#8b93a1'; ctx.fillText(label, 5, r * rowH + 12);
  });
  if (progress !== null) { ctx.fillStyle = '#ffffff'; ctx.fillRect(Math.round(progress * w), 0, 2, h); }
}
function renderSampler(): void {
  const snap = sampler?.snapshot(), state = snap?.state ?? 'idle', running = ACTIVE.includes(state);
  $<HTMLButtonElement>('s-play').disabled = !plan || (running && state !== 'paused') || state === 'closed';
  $('s-play').classList.toggle('is-on', state === 'playing');
  $<HTMLButtonElement>('s-stop').disabled = !running;
  $<HTMLButtonElement>('s-save').disabled = !plan;
  const noRecipe = !loaded?.pack.recipes.length;
  seedInput.disabled = running || noRecipe; $<HTMLButtonElement>('dice').disabled = running || noRecipe;
  for (const [id, s] of [['s-explore', 'explore'], ['s-drive', 'drive']] as const) {
    $(id).setAttribute('aria-checked', String(samplerState === s)); $<HTMLButtonElement>(id).disabled = running || noRecipe;
  }
  const shown = running && activePlan ? activePlan : plan;
  drawGrid(shown, running && snap?.durationSeconds ? snap.elapsedSeconds / snap.durationSeconds : null);
  setText('sampler-status', state === 'playing' ? `Playing seed ${activePlan?.seed} · ${activePlan?.state} · ${(snap?.elapsedSeconds ?? 0).toFixed(1)}s of ${(snap?.durationSeconds ?? 0).toFixed(1)}s`
    : state === 'loading' || state === 'scheduled' ? 'Getting ready…' : state === 'paused' ? 'Paused' : state === 'ended' ? 'Pattern finished. Press ▶ to hear it again or roll a new seed.'
    : samplerNote ? samplerNote : plan ? `Seed ${plan.seed} · ${plan.state} · ${plan.events.length} hits ready. Press ▶ to hear it.` : loaded && !loaded.pack.recipes.length ? 'Pattern sampler unavailable: this audition pack has no samples or recipes. Use the DJ Booth.' : loaded ? 'Pick a valid seed.' : 'Loading…');
}

// ---------- library ----------
const pageLibrary = new PageLibrary();
let historyPanel: ReturnType<typeof mountLibraryPanel> | null = null;
const djHistory = new PlaybackHistory(pageLibrary, error => historyPanel?.error(error));
const samplerHistory = new PlaybackHistory(pageLibrary, error => historyPanel?.error(error));
let preferencesTouched = false;
let librarySnapshot: MusicLibrarySnapshot | null = null;
const libError = $('lib-error');
async function getLibrary(): Promise<MusicLibrary> { return pageLibrary.library(); }
const safeId = (raw: string): string => raw.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 96);
async function saveVibe(): Promise<void> {
  if (!loaded || !plan) return;
  samplerError.textContent = '';
  const pack = loaded.pack, recipe = pack.recipes[0]!;
  try {
    const lib = await getLibrary();
    let snap = await lib.read();
    if (!snap.catalogue.some(e => e.pack.id === pack.id && e.pack.revision === pack.revision)) snap = await lib.registerPack(pack, snap.revision);
    const replay = await captureRecipeReplay(pack, {recipe: {id: recipe.id, revision: recipe.revision}, seed: plan.seed, state: plan.state, allowFixtures: true});
    const id = safeId(`${pack.id}-${pack.revision}-seed-${plan.seed}-${plan.state}`);
    librarySnapshot = await lib.saveVibe({id, label: `Seed ${plan.seed} · ${plan.state === 'drive' ? 'Drive' : 'Explore'} · ${packChoice ? PACKS[packChoice].label : pack.id}`, replay}, snap.revision);
    samplerNote = `Saved to Library as “Seed ${plan.seed} · ${plan.state}”.`; renderSampler();
    renderVibes();
  } catch (error) { samplerError.textContent = `Couldn’t save: ${message(error)}`; }
}
async function refreshLibrary(): Promise<void> {
  try { librarySnapshot = await (await getLibrary()).read(); libError.textContent = ''; }
  catch (error) { libError.textContent = message(error); }
  renderVibes();
}
function renderVibes(): void {
  const list = $('lib-vibes'); list.replaceChildren();
  const vibes = librarySnapshot?.vibes ?? [];
  if (!vibes.length) { list.append(make('li', {className: 'empty', textContent: 'Nothing saved yet. Press ♥ in Produce.'})); return; }
  for (const vibe of vibes) {
    const samePack = !!loaded && vibe.replay.pack.id === loaded.pack.id && vibe.replay.pack.revision === loaded.pack.revision;
    const restore = button('Open', () => { void restoreVibe(vibe.id); }, 'chip', `Open ${vibe.label} in Produce`);
    restore.disabled = !samePack;
    if (!samePack) restore.title = 'Saved with another pack — switch packs in the top bar first.';
    list.append(make('li', {}, make('span', {textContent: vibe.label}),
      make('span', {className: 'tag', textContent: samePack ? 'this pack' : `pack ${vibe.replay.pack.id}`}), restore,
      button('Delete', () => { void removeVibe(vibe.id); }, 'chip', `Delete ${vibe.label}`)));
  }
}
async function restoreVibe(id: string): Promise<void> {
  if (!loaded) return;
  libError.textContent = '';
  try {
    const restored = await (await getLibrary()).resolveVibe(id, loaded.pack, {allowFixtures: true});
    if (samplerActive()) sampler!.stop();
    seedInput.value = String(restored.seed); samplerState = restored.state; plan = restored; activePlan = null;
    samplerNote = `Opened seed ${restored.seed} · ${restored.state}. Stopped — press ▶ to hear it.`;
    showTab('produce'); renderSampler();
  } catch (error) { libError.textContent = message(error); }
}
async function removeVibe(id: string): Promise<void> {
  try {
    const lib = await getLibrary(), snap = await lib.read();
    librarySnapshot = await lib.removeVibe(id, snap.revision);
  } catch (error) { libError.textContent = message(error); }
  renderVibes();
}
function renderTracks(): void {
  const body = $('lib-tracks'); body.replaceChildren();
  for (const asset of loaded?.pack.assets ?? []) {
    const rec = asset.source_kind === 'recording';
    body.append(make('tr', {},
      make('td', {textContent: asset.title}),
      make('td', {}, make('span', {className: `tag ${rec ? 'rec' : 'smp'}`, textContent: rec ? 'Song' : 'Sample'})),
      make('td', {textContent: asset.timing ? `${asset.timing.bpm}${packChoice === 'rated' ? ' requested · grid unmeasured' : ''}` : '—'}),
      make('td', {textContent: asset.key ?? '—'}),
      make('td', {textContent: clock(asset.file.frames / asset.file.sample_rate)}),
      make('td', {}, make('span', {className: 'tag', textContent: asset.eligibility})),
      make('td', {textContent: ratedCatalog?.takes.find(t => ratedCatalog?.pair?.asset_ids[ratedCatalog.pair.take_ids.indexOf(t.id)] === asset.id)?.rating ?? '—'})));
  }
}

async function loadRatedCatalog(): Promise<void> {
  const hint = $('rated-inventory'); hint.hidden = false;
  try {
    const response = await fetch('/local/s16-rated/catalog.json', {cache: 'no-store'});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const value = await response.json() as RatedCatalog;
    if (value.schema_version !== 'eutonos.rated-catalog.v1' || !Array.isArray(value.takes)) throw new Error('Unknown inventory format');
    ratedCatalog = value;
    hint.textContent = `Private rated inventory: ${value.takes.length} takes · ${['love', 'like', 'dislike'].map(r => `${value.takes.filter(t => t.rating === r).length} ${r}`).join(' · ')}. Taste ratings do not confer playback review. Only the explicitly selected pair is available for audition; dislikes are never added from the inventory.`;
  } catch (error) { hint.textContent = `Rated inventory unavailable: ${message(error)}`; }
}
let exportingRated = false;
$('export-rated').addEventListener('click', () => { void (async () => {
  exportingRated = true; renderGenerator();
  setText('export-rated-status', 'Exporting all rated takes, including dislikes…');
  try {
    const result = await api<{path?: string; count?: number}>('/api/exports/rated', {method: 'POST', body: '{}'});
    setText('export-rated-status', `Private rated snapshot exported${result.path ? `: ${result.path}` : ''}. Select and import a pair separately for DJ audition.`);
  } catch (error) { setText('export-rated-status', `Rated export failed: ${message(error)}`); }
  finally { exportingRated = false; renderGenerator(); }
})(); });

// ---------- AI generator (Music Studio service) ----------
interface Take { id: string; title?: string; description?: string; duration_seconds?: number; bpm?: number; key?: string; starred?: boolean; rejected?: boolean; rating?: Rating | null; created_at?: string; }
type Rating = 'love' | 'like' | 'dislike';
const RATINGS: ReadonlyArray<[Rating, string, string]> = [['love', '❤️', 'Love'], ['like', '👍', 'Like'], ['dislike', '👎', 'Nope']];
/** Music Studio's rating; older servers only sent starred (= love) and rejected (= dislike). */
function ratingOf(take: Take): Rating | null { return take.rating ?? (take.starred ? 'love' : take.rejected ? 'dislike' : null); }
let engine: 'offline' | 'stopped' | 'loading' | 'ready' | 'busy' = 'offline';
let takes: Take[] = [];
let jobId: string | null = null;
let generationPending = false;
let jobStage = '';
const genError = $('gen-error');
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${STUDIO_API}${path}`, {...init, headers: {'content-type': 'application/json', ...(init?.headers ?? {})}});
  const body = await response.json().catch(() => ({})) as T & {error?: string};
  if (!response.ok) throw new Error(body.error ?? `Music Studio answered ${response.status}`);
  return body;
}
async function pollHealth(): Promise<void> {
  const before = engine;
  try {
    const health = await api<{engine: string}>('/api/health', {signal: AbortSignal.timeout(2500)});
    engine = (['stopped', 'loading', 'ready', 'busy'].includes(health.engine) ? health.engine : 'stopped') as typeof engine;
  } catch { engine = 'offline'; }
  if (before === 'offline' && engine !== 'offline') void refreshTakes();
  renderGenerator();
}
async function refreshTakes(): Promise<void> {
  if (engine === 'offline') { renderTakes(); return; }
  try {
    const body = await api<Take[] | {takes: Take[]}>('/api/takes');
    takes = (Array.isArray(body) ? body : body.takes ?? []).filter(t => t && typeof t.id === 'string');
  } catch (error) { genError.textContent = message(error); }
  renderTakes();
}
$('gen-engine').addEventListener('click', () => { void (async () => {
  genError.textContent = '';
  try { await api('/api/engine/start', {method: 'POST', body: '{}'}); engine = 'loading'; } catch (error) { genError.textContent = message(error); }
  renderGenerator();
})(); });
$('gen-form').addEventListener('submit', event => { event.preventDefault(); void generate(); });
async function generate(): Promise<void> {
  if (generationPending || jobId !== null) return;
  genError.textContent = '';
  const body = {
    description: $<HTMLTextAreaElement>('gen-description').value.trim(),
    bpm: Number($<HTMLInputElement>('gen-bpm').value), key: $<HTMLSelectElement>('gen-key').value,
    duration_seconds: Number($<HTMLSelectElement>('gen-length').value), instrumental: $<HTMLInputElement>('gen-instrumental').checked,
    variations: Number($<HTMLSelectElement>('gen-variations').value),
    thinking: !$<HTMLInputElement>('gen-quick').checked,
  };
  if (!body.description) { genError.textContent = 'Describe the music first.'; return; }
  generationPending = true; renderGenerator();
  try {
    const job = await api<{job_id: string}>('/api/generate', {method: 'POST', body: JSON.stringify(body)});
    generationPending = false;
    jobId = job.job_id; jobStage = 'Queued'; engine = 'busy'; renderGenerator();
    for (;;) {
      await new Promise(r => setTimeout(r, 1500));
      const status = await api<{status: string; progress?: number; error?: string; stage?: string}>(`/api/jobs/${encodeURIComponent(job.job_id)}`);
      if (status.stage) { jobStage = status.stage; renderGenerator(); }
      $('gen-progress-bar').style.width = `${Math.round((status.progress ?? 0) * 100)}%`;
      if (status.status === 'failed' || status.status === 'error') throw new Error(status.error ?? 'Generation failed.');
      if (status.status === 'done' || status.status === 'complete' || status.status === 'completed') break;
    }
    await refreshTakes();
  } catch (error) { genError.textContent = message(error); }
  finally { generationPending = false; jobId = null; jobStage = ''; renderGenerator(); void pollHealth(); }
}
function renderGenerator(): void {
  const light = $('gen-light');
  light.className = `light ${engine === 'offline' ? 'off' : engine === 'ready' ? 'ok' : engine === 'stopped' ? '' : 'busy'}`;
  setText('gen-status', generationPending ? 'Submitting generation request…' : engine === 'offline' ? 'Music Studio not running' : jobId ? (jobStage || 'Generating…') : engine === 'stopped' ? 'Engine off — Generate starts it (about 1½ minutes the first time)' : engine === 'loading' ? 'Engine warming up (about 1½ minutes)…' : engine === 'busy' ? 'Busy with another job…' : 'Ready');
  $('gen-offline').hidden = engine !== 'offline';
  const engineButton = $<HTMLButtonElement>('gen-engine'); engineButton.hidden = engine !== 'stopped';
  const canGenerate = (engine === 'ready' || engine === 'stopped') && !generationPending && jobId === null;
  const form = $<HTMLFormElement>('gen-form'); form.classList.toggle('is-disabled', engine === 'offline');
  $<HTMLButtonElement>('gen-go').disabled = !canGenerate;
  setText('gen-go', generationPending ? 'Submitting…' : jobId ? 'Generating…' : 'Generate');
  $('gen-progress').hidden = jobId === null;
  $<HTMLButtonElement>('export-rated').disabled = engine === 'offline' || exportingRated;
  $('lib-takes-hint').hidden = engine !== 'offline';
}
function stopPreview(): void {
  ++previewEpoch;
  preview.pause(); preview.removeAttribute('src'); previewing = null;
  if (!djActive() && !samplerActive() && !auditionPanel?.ownsOutput) releaseOwnership();
  renderTakes();
}
async function togglePreview(take: Take): Promise<void> {
  if (previewing === take.id) { stopPreview(); return; }
  const epoch = ++previewEpoch;
  preview.pause(); previewing = take.id; renderTakes();
  try {
    await takeOver('preview');
    if (epoch !== previewEpoch) return;
    preview.src = `${STUDIO_API}/api/takes/${encodeURIComponent(take.id)}/audio`;
    preview.volume = Number(volume.value); preview.muted = muted;
    await acquireOwnership();
    if (epoch !== previewEpoch) return;
    await preview.play();
  } catch (error) {
    if (epoch !== previewEpoch) return;
    genError.textContent = message(error); stopPreview();
  }
  renderTakes();
}
preview.addEventListener('ended', stopPreview);
async function patchTake(take: Take, change: Partial<Take>): Promise<void> {
  try { Object.assign(take, await api<Take>(`/api/takes/${encodeURIComponent(take.id)}`, {method: 'PATCH', body: JSON.stringify(change)}), change); }
  catch (error) { genError.textContent = message(error); }
  renderTakes();
}
async function exportTake(take: Take, note: HTMLElement): Promise<void> {
  note.textContent = 'Exporting…';
  try { const r = await api<{path: string}>(`/api/takes/${encodeURIComponent(take.id)}/export`, {method: 'POST', body: JSON.stringify({target: 'eutonos'})}); note.textContent = `Saved: ${r.path}`; }
  catch (error) { note.textContent = `Export failed: ${message(error)}`; }
}
function takeRow(take: Take, full: boolean): HTMLLIElement {
  const meta = [take.duration_seconds ? `${Math.round(take.duration_seconds)}s` : '', take.bpm ? `${take.bpm} BPM` : '', take.key ?? ''].filter(Boolean).join(' · ');
  const rating = ratingOf(take);
  const row = make('li', {className: `take${rating ? ' is-' + rating : ''}`},
    button(previewing === take.id ? '■' : '▶', () => { void togglePreview(take); }, 'chip', `${previewing === take.id ? 'Stop' : 'Preview'} ${take.title ?? take.id}`),
    make('span', {className: 'take-title', textContent: take.title ?? take.description ?? take.id, title: take.description ?? ''}),
    make('span', {className: 'take-meta', textContent: meta}));
  for (const [value, icon, label] of RATINGS) {
    const on = rating === value;
    const chip = button(icon, () => { void patchTake(take, {rating: on ? null : value}); }, `chip rate${on ? ' on' : ''}`, `${label} ${take.title ?? take.id}`);
    chip.setAttribute('aria-pressed', String(on));
    row.append(chip);
  }
  if (full) {
    const note = make('span', {className: 'take-meta'});
    row.append(button('Export this take', () => { void exportTake(take, note); }, 'chip', `Export ${take.title ?? take.id} for EUTONOS`), note);
  }
  return row;
}
function renderTakes(): void {
  const recent = $('gen-takes'), all = $('lib-takes');
  recent.replaceChildren(...takes.filter(t => ratingOf(t) !== 'dislike').slice(0, 4).map(t => takeRow(t, false)));
  all.replaceChildren(...(engine === 'offline' ? [] : takes.length ? takes.map(t => takeRow(t, true)) : [make('li', {className: 'empty', textContent: 'No takes yet. Generate one in Produce.'})]));
}

// ---------- lifecycle ----------
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return;
  // S17 exception (opt-in): while streaming to the phone the listener is on the phone.
  const keepDj = !!phoneStream?.enabled && phoneBackground.checked;
  if (dj && !keepDj && ['loading', 'scheduled', 'playing'].includes(dj.snapshot().player.state)) {
    pauseReason = 'Paused because the tab was hidden. Press ▶ to continue.'; void send({type: 'transport', action: 'pause'});
  }
  if (sampler && ['loading', 'scheduled', 'playing'].includes(sampler.snapshot().state)) void sampler.pause().catch(() => undefined);
  if (previewing) stopPreview();
  auditionPanel?.stop();
});
window.addEventListener('pagehide', () => {
  djHistory.observe(loaded?.pack ?? null, dj?.snapshot().player ?? null);
  samplerHistory.observe(loaded?.pack ?? null, sampler?.snapshot() ?? null, activePlan ? [activePlan] : []);
  djHistory.finish(); samplerHistory.finish();
  phoneAuto?.end();
  phoneStream?.stop();
  const a = dj, b = sampler; dj = null; djPlayer = null; sampler = null;
  void a?.dispose().catch(() => undefined); void b?.dispose().catch(() => undefined);
  void auditionPanel?.dispose();
  stopPreview(); releaseOwnership();
});
function tick(): void {
  djHistory.observe(loaded?.pack ?? null, dj?.snapshot().player ?? null);
  samplerHistory.observe(loaded?.pack ?? null, sampler?.snapshot() ?? null, activePlan ? [activePlan] : []);
  renderTop();
  if (isSet) { runAuto(); runPerformer(); }
  if (currentTab === 'dj') renderDj();
  if (currentTab === 'produce') renderSampler();
  const idle = (s: string | undefined) => !s || ['idle', 'ended', 'closed'].includes(s);
  if (ownership && !previewing && !auditionPanel?.ownsOutput && idle(dj?.snapshot().player.state) && idle(sampler?.snapshot().state)) releaseOwnership();
}
historyPanel = mountLibraryPanel($('panel-library'), pageLibrary, {pack: () => loaded?.pack ?? null});
volume.addEventListener('input', () => { preferencesTouched = true; });
function saveMasterPreferences(): void {
  preferencesTouched = true;
  void pageLibrary.preferences({volume: Number(volume.value), muted}).catch(error => historyPanel?.error(error));
}
volume.addEventListener('change', saveMasterPreferences);
muteButton.addEventListener('click', saveMasterPreferences);
void restorePagePreferences(pageLibrary, () => !preferencesTouched && !dj && !sampler && !previewing,
  value => { volume.value = String(value.volume); muted = value.muted; renderTop(); },
  error => historyPanel?.error(error));
tabs.library.addEventListener('click', () => { void historyPanel?.refresh(); });
function frame(): void { tick(); requestAnimationFrame(frame); }
// Some embedded or occluded windows stop animation frames; keep the clock reconciling anyway.
setInterval(tick, 250);
async function initialize(): Promise<void> {
  const tab = params.get('tab');
  showTab(tab === 'produce' || tab === 'library' ? tab : 'dj');
  try {
    if (!window.isSecureContext || !window.AudioContext || !navigator.locks || !crypto.subtle) throw new Error('Open this page on http://127.0.0.1 in a current browser.');
    if (!packChoice) throw new Error('Unknown pack. Choose one in the top bar.');
    packInput.value = packChoice;
    if (packChoice === 'rated') { handoffMode = 'direct'; await loadRatedCatalog(); }
    const manifest = new URL(PACKS[packChoice].manifest, location.href);
    if (isSet) {
      handoffMode = 'mix';
      $('set-panel').hidden = false;
      setText('sampler-sub', 'No samples or recipes in this pack');
      setText('dj-next', 'Next ▸');
      if (sourcesActive) {
        // DJ song sources: the pool is the union of the ticked sources, served by the relay as a virtual set pack.
        setText('global-status', 'Song sources: scanning the ticked sources…');
        const store = sourcesStore!;
        for (let waited = 0; waited < 40; waited++) {
          await store.refresh();
          if (store.view && !store.view.pool.scanning && store.view.pool.rev !== 'none') break;
          if (!store.reachable) break;
          await new Promise<void>(next => setTimeout(next, 250));
        }
        if (store.view) for (const song of store.view.songs) songMemory.set(song.assetId, song);
        sourcesCard?.render(store.view, store.ticks(), store.lastProblem);
        if (store.view?.pool.ok) await loadPool();
        else setText('global-status', `Song sources: ${store.view?.pool.message ?? store.lastProblem ?? 'the PC relay did not answer.'}`);
      } else {
        await loadRatedCatalog();
        // Lazy: only the manifest is fetched now; each song is fetched and decoded when it is needed.
        loaded = await loadBrowserPack(manifest, true, fetch, {allowUnreviewed: true, set: true});
        const songs = loaded.pack.assets.filter(a => a.source_kind === 'recording');
        setText('global-status', `${PACKS.set.label} loaded · ${songs.length} songs · requested BPMs ${songs.map(a => a.timing?.bpm ?? '?').join(', ')} · unreviewed audition · listening untested`);
        getDj();
        await queueWholeSet(null);
      }
      // `?dossiers=off` keeps the older lazy behaviour (songs are fetched only when played); checks that assert it use it.
      if (params.get('dossiers') !== 'off') dossiers?.start();
      renderTracks(); preparePlan(); renderPhoneStream();
      renderDj(); renderSampler(); renderGenerator(); void refreshLibrary();
      void pollHealth(); setInterval(() => { if (!document.hidden) void pollHealth(); }, 4000);
      return;
    }
    const candidate = packChoice === 'rated'
      ? await loadBrowserPack(manifest, true, fetch, {allowUnreviewed: true, maxBytes: 128 * 1024 * 1024})
      : await loadBrowserPack(manifest, true);
    const route = candidate.pack.routes[0];
    const find = (ref: {id: string; revision: number}) => candidate.pack.assets.find(a => a.id === ref.id && a.revision === ref.revision);
    const a = route && find(route.from), b = route && find(route.to);
    if (!a?.timing || !b?.timing) throw new Error('This pack needs one A → B route between two timed songs.');
    loaded = candidate; deckAssets = {a, b};
    for (const [side, asset] of [['a', a], ['b', b]] as const) {
      setText(`deck-${side}-title`, asset.title);
      setText(`deck-${side}-meta`, `${asset.timing!.bpm} ${packChoice === 'rated' ? 'requested BPM · grid unmeasured · unreviewed' : 'BPM'} · ${asset.key ?? 'no key'} · ${asset.timing!.bars} bars`);
      peaks.set(asset.id, computePeaks(asset));
    }
    setText('sampler-sub', !candidate.pack.recipes.length ? 'No samples or recipes in this pack' : `${PACKS[packChoice].label} · 8 bars · 120 BPM · A minor`);
    setText('global-status', `${PACKS[packChoice].label} loaded · ${candidate.pack.assets.length} sounds · ${a.timing.bpm} ${packChoice === 'rated' ? 'requested BPM · grid unmeasured · unreviewed audition' : 'BPM'} · ${a.key ?? 'no key'}`);
    renderTracks(); preparePlan();
  } catch (error) {
    if (!packChoice) packInput.selectedIndex = -1;
    setText('global-status', `Couldn’t load the pack: ${message(error)}`);
    djError.textContent = message(error);
  }
  renderDj(); renderSampler(); renderGenerator(); void refreshLibrary();
  void pollHealth(); setInterval(() => { if (!document.hidden) void pollHealth(); }, 4000);
}
void initialize();
requestAnimationFrame(frame);

// S12 observes this exact page/controller; manual commands stay in the existing UI.
installMcMonitor(() => {
  const snapshot = dj?.snapshot();
  return {
    ready: loaded !== null,
    requested: snapshot ? {state: snapshot.control.requested.state,
      genre: snapshot.control.requested.genreId, hold: snapshot.control.requested.hold} : null,
    planned: snapshot?.control.planned?.source.id ?? null,
    renderer: snapshot ? {state: snapshot.player.state, context: snapshot.player.contextState,
      source: snapshot.control.audible?.source?.id ?? null} : null,
  };
});
