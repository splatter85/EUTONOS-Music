import {installMcMonitor} from './mc-monitor.js';
import {PageLibrary, PlaybackHistory, mountLibraryPanel, restorePagePreferences} from './page-library.js';
import {AudioGate} from './audio-gate.js';
import {loadBrowserPack, type LoadedBrowserPack} from '../src/browser-pack.js';
import {SmallPlayer} from '../src/player.js';
import {DeterministicDj, type DjCommandResult, type DjHandoff} from '../src/dj.js';
import {CONTROL_VERSION, type ControlRequest} from '../src/control.js';
import type {MusicState} from '../src/pack-types.js';
import {PhoneStream, relayFromLocation, takeRelayToken} from './phone-stream.js';
import type {PhoneCommand} from './phone-protocol.js';

/** The DJ plays one pack per page load; switching navigates, so pagehide disposes the old player. */
const PACKS = {
  s01: {manifest: '/fixtures/s01/manifest.json', label: 'S01 original fixture'},
  'mock-fl': {manifest: '/generated/s06-mock-fl/pack/manifest.json', label: 'S06 imported mock'},
  fl: {manifest: '/local/s09-fl/pack/manifest.json', label: 'S09 real FL (owner-local)'},
} as const;
type PackChoice = keyof typeof PACKS;
const requestedPack = new URLSearchParams(location.search).get('pack') ?? 's01';
const packChoice: PackChoice | null = Object.hasOwn(PACKS, requestedPack) ? requestedPack as PackChoice : null;

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing UI element: ${id}`);
  return found as T;
}
const buttonIds = ['queue-a', 'queue-b', 'play', 'pause', 'stop', 'next-song', 'cancel-next', 'hold', 'apply-state', 'apply-genre', 'mute'] as const;
const buttons = Object.fromEntries(buttonIds.map(id => [id, element<HTMLButtonElement>(id)])) as Record<typeof buttonIds[number], HTMLButtonElement>;
const volume = element<HTMLInputElement>('volume');
const stateInput = element<HTMLSelectElement>('state');
const genreInput = element<HTMLInputElement>('genre');
const handoffInput = element<HTMLSelectElement>('handoff');
const mixPitch = element<HTMLInputElement>('mix-pitch');
const mixReturn = element<HTMLInputElement>('mix-return');
const packInput = element<HTMLSelectElement>('dj-pack');
const progress = element<HTMLProgressElement>('progress');
const queueList = element<HTMLUListElement>('queue');
const errorBox = element('error');
let loaded: LoadedBrowserPack | null = null;
let dj: DeterministicDj | null = null;
let player: SmallPlayer | null = null;
let ownership: Promise<void> | null = null;
let releaseLock: (() => void) | null = null;
let leaseEpoch = 0;
let pauseReason = '';
let lastQueueKey = '';
let lastResult: DjCommandResult | null = null;
let failed = false;
const pageLibrary = new PageLibrary();
let libraryPanel: ReturnType<typeof mountLibraryPanel> | null = null;
const playbackHistory = new PlaybackHistory(pageLibrary, error => libraryPanel?.error(error));
let preferencesTouched = false, initialMuted = false;
function savePreferences(): void {
  preferencesTouched = true;
  void pageLibrary.preferences({volume: Number(volume.value),
    muted: dj?.snapshot().control.requested.muted ?? initialMuted}).catch(error => libraryPanel?.error(error));
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function setText(id: string, value: string): void {
  const target = element(id);
  if (target.textContent !== value) target.textContent = value;
}
function title(id: string | null): string {
  if (id === null) return 'None';
  if (loaded?.pack.recipes.some(recipe => recipe.id === id)) return 'Procedural bridge';
  return loaded?.pack.assets.find(asset => asset.id === id)?.title ?? id;
}
function routeIds(): {a: string; b: string} | null {
  const route = loaded?.pack.routes[0];
  return route ? {a: route.from.id, b: route.to.id} : null;
}
function seconds(value: number): string { return `${Math.max(0, value).toFixed(1)}s`; }
function releaseOwnership(): void {
  ++leaseEpoch;
  releaseLock?.();
  releaseLock = null;
  ownership = null;
}
function acquireOwnership(): Promise<void> {
  if (ownership) return ownership;
  const epoch = leaseEpoch;
  ownership = new Promise<void>((resolve, reject) => {
    void navigator.locks.request('eutonos-music-s02-playback', {ifAvailable: true}, lock => {
      if (epoch !== leaseEpoch) { reject(new Error('Playback was cancelled.')); return; }
      if (!lock) { reject(new Error('Another tab owns playback. Press Stop there, then Play here.')); return; }
      return new Promise<void>(release => { releaseLock = release; resolve(); });
    }).catch(reject);
  }).catch(error => {
    if (epoch === leaseEpoch) ownership = null;
    throw error;
  });
  return ownership;
}
function getDj(): DeterministicDj {
  if (dj) return dj;
  if (!loaded) throw new Error('The pack is not loaded.');
  const route = loaded.pack.routes[0];
  if (!route) throw new Error('The pack has no A → B route.');
  player = new SmallPlayer(new AudioContext(), loaded, route.id);
  dj = new DeterministicDj(player, loaded, 'explore',
    {handoff: handoffInput.value as DjHandoff,
      mix: {allowPitchShift: mixPitch.checked, returnToOriginalTempo: mixReturn.checked}});
  dj.setVolume(Number(volume.value));
  if (initialMuted) void dj.request(makeRequest(dj, {type: 'transport', action: 'mute'}));
  return dj;
}
type Action = ControlRequest extends infer Request ? Request extends ControlRequest ? Omit<Request, 'schemaVersion' | 'commandId' | 'expectedRevision' | 'source'> : never : never;
function makeRequest(controller: DeterministicDj, action: Action): ControlRequest {
  return {...action, schemaVersion: CONTROL_VERSION, commandId: crypto.randomUUID(), expectedRevision: controller.snapshot().control.revision, source: 'manual'} as ControlRequest;
}
async function request(action: Action): Promise<void> {
  errorBox.textContent = '';
  try {
    const controller = getDj();
    playbackHistory.observe(loaded?.pack ?? null, controller.snapshot().player);
    const ownershipPromise = action.type === 'transport' && action.action === 'play' ? acquireOwnership() : undefined;
    let result = await controller.request(makeRequest(controller, action), ownershipPromise);
    if (action.type === 'transport' && result.receipt.status === 'rejected' && result.receipt.code === 'stale-revision') {
      result = await controller.request(makeRequest(controller, action), ownershipPromise);
    }
    if (dj !== controller) return;
    lastResult = result;
    if (result.execution.status === 'failed' || result.receipt.status === 'rejected') errorBox.textContent = result.execution.reason;
    if (action.type === 'transport' && action.action === 'play' && result.execution.status !== 'failed') pauseReason = '';
  } catch (error) { errorBox.textContent = message(error); }
  finally { render(); }
}

buttons['queue-a'].addEventListener('click', () => { const ids = routeIds(); if (ids) void request({type: 'queueTrack', trackId: ids.a}); });
buttons['queue-b'].addEventListener('click', () => { const ids = routeIds(); if (ids) void request({type: 'queueTrack', trackId: ids.b}); });
packInput.addEventListener('change', () => {
  const url = new URL(location.href);
  if (packInput.value === 's01') url.searchParams.delete('pack'); else url.searchParams.set('pack', packInput.value);
  location.assign(url.href);
});
buttons.play.addEventListener('click', () => { void request({type: 'transport', action: 'play'}); });
buttons.pause.addEventListener('click', () => { void request({type: 'transport', action: dj?.snapshot().player.state === 'paused' ? 'play' : 'pause'}); });
buttons.stop.addEventListener('click', () => { pauseReason = ''; void request({type: 'transport', action: 'stop'}); });
buttons['next-song'].addEventListener('click', () => { void request({type: 'nextSong'}); });
buttons['cancel-next'].addEventListener('click', () => { void request({type: 'cancelNext'}); });
buttons.hold.addEventListener('click', () => { void request({type: 'hold', enabled: !dj?.snapshot().control.requested.hold}); });
buttons['apply-state'].addEventListener('click', () => { void request({type: 'setState', state: stateInput.value as MusicState}); });
buttons['apply-genre'].addEventListener('click', () => { void request({type: 'requestGenre', genreId: genreInput.value.trim() || null}); });
buttons.mute.addEventListener('click', () => { void request({type: 'transport', action: (dj?.snapshot().control.requested.muted ?? initialMuted) ? 'unmute' : 'mute'}); });
volume.addEventListener('input', () => { if (dj) dj.setVolume(Number(volume.value)); });
handoffInput.addEventListener('change', () => { dj?.setHandoff(handoffInput.value as DjHandoff); render(); });
for (const input of [mixPitch, mixReturn]) input.addEventListener('change', () => {
  dj?.setMixOptions({allowPitchShift: mixPitch.checked, returnToOriginalTempo: mixReturn.checked});
  render();
});
const bridgeStatus = {'lead-in': 'Bridge entering — A fades for one bar', bridge: 'Procedural bridge playing',
  tail: 'B entered — bridge percussion fades', complete: 'Handoff complete'} as const;

function render(): void {
  const snapshot = dj?.snapshot();
  playbackHistory.observe(loaded?.pack ?? null, snapshot?.player ?? null);
  const player = snapshot?.player;
  const control = snapshot?.control;
  const state = player?.state ?? 'idle';
  const running = ['loading', 'scheduled', 'playing', 'paused'].includes(state);
  const ready = loaded !== null;
  for (const button of Object.values(buttons)) button.disabled = !ready;
  handoffInput.disabled = !ready;
  packInput.disabled = running;
  buttons.pause.disabled = !ready || !running;
  buttons.pause.textContent = state === 'paused' ? 'Resume' : 'Pause';
  buttons['cancel-next'].disabled = !ready || (player?.mix?.phase !== 'preparing' &&
    (!snapshot?.pending || snapshot.pending.phase !== 'scheduled'
    || (player?.handoff != null && player.handoff.phase !== 'scheduled')));
  buttons.play.disabled = !ready || (running && state !== 'paused');
  buttons.hold.setAttribute('aria-pressed', String(control?.requested.hold ?? false));
  buttons.hold.textContent = control?.requested.hold ? 'Hold: on' : 'Hold state & genre';
  buttons.mute.setAttribute('aria-pressed', String(control?.requested.muted ?? initialMuted));
  buttons.mute.textContent = (control?.requested.muted ?? initialMuted) ? 'Unmute' : 'Mute';
  setText('requested-target', `${control?.requested.state ?? 'explore'} · ${control?.requested.genreId ?? 'any genre'}${control?.requested.hold ? ' · held' : ''}`);
  setText('now-title', player?.now.length ? player.now.map(title).join(' + ') : 'Nothing playing');
  setText('now-detail', `${state}${player?.muted ? ' · muted' : ''} · ${seconds(player?.elapsedSeconds ?? 0)} / ${seconds(player?.durationSeconds ?? 0)}`);
  setText('next-title', player?.next ? title(player.next) : 'Nothing scheduled');
  const bridge = player?.handoff?.bridge;
  const mix = player?.mix;
  element('mix-options').hidden = handoffInput.value !== 'mix';
  element('mix-detail').hidden = handoffInput.value !== 'mix' && !mix;
  const details = mix?.summary;
  setText('mix-detail', mix ? `${mix.reason}${details ? ` B ${details.toBpm.toFixed(2)} -> ${details.fromBpm.toFixed(2)} BPM; pitch ${details.pitchSemitones >= 0 ? '+' : ''}${details.pitchSemitones} semitones; heuristic confidence ${details.confidence.toFixed(2)}.` : ''}`
    : 'Choose Next Song to analyze and prepare an automatic mix.');
  setText('next-detail', snapshot?.pending ? `${snapshot.pending.kind} · ${snapshot.pending.phase}${player?.transitionInSeconds !== null && player?.transitionInSeconds !== undefined ? ` · in ${seconds(player.transitionInSeconds)}` : ''}${bridge ? ` · bridge seed ${bridge.seed} · ${bridge.state}` : ''}` : 'Choose Next Song or add a track to the queue.');
  setText('status', state === 'loading' ? 'Preparing audio…' : state === 'closed' ? 'Player closed — reload to start a new session.' : state === 'ended' ? 'Playback ended' : state === 'paused' ? pauseReason || 'Paused — the audio clock is suspended.' : player?.handoff && player.handoff.phase !== 'scheduled' ? bridgeStatus[player.handoff.phase] : player?.transition === 'mixing' ? 'Crossfading A → B' : player?.transition === 'complete' ? 'Handoff complete' : state === 'playing' ? 'Playing' : state === 'scheduled' ? 'Scheduled — waiting for the audio clock' : ready ? `Ready — ${PACKS[packChoice!].label} — press Play to start` : failed ? 'Pack unavailable — choose a pack.' : 'Loading pack…');
  if (mix?.phase === 'preparing' && state === 'playing') setText('status', 'Playing A - preparing automatic mix...');
  if (mix?.phase === 'mixing') setText('status', 'Mixing A -> B');
  progress.value = player && player.durationSeconds > 0 ? Math.min(1, player.elapsedSeconds / player.durationSeconds) : 0;
  setText('clock-detail', player ? `${player.contextState} · ${player.sampleRate} Hz · frame ${player.currentFrame} · generation ${player.engineGeneration}` : 'Audio context starts on your first control request.');
  const result = snapshot?.last ?? lastResult;
  setText('execution', result ? `${result.receipt.status} · ${result.execution.status} · ${result.execution.reason}` : 'No command yet. Acceptance and playback are separate steps.');
  setText('revision', `Revision ${control?.revision ?? 0}`);
  const ids = routeIds();
  for (const id of ['a', 'b'] as const) element(`track-${id}`).classList.toggle('is-active', ids !== null && (player?.now.includes(ids[id]) ?? false));
  const queue = control?.queue ?? [];
  const queueKey = queue.map(entry => `${entry.commandId}:${entry.trackId}`).join('|');
  if (queueKey !== lastQueueKey || !queueList.childElementCount) {
    lastQueueKey = queueKey;
    queueList.replaceChildren();
    if (!queue.length) {
      const empty = document.createElement('li'); empty.className = 'empty-queue'; empty.textContent = 'Manual queue is empty.'; queueList.append(empty);
    }
    for (const [index, entry] of queue.entries()) {
      const item = document.createElement('li');
      const label = document.createElement('span'); label.textContent = `${index + 1}. ${title(entry.trackId)}`;
      const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancel'; cancel.setAttribute('aria-label', `Cancel queued ${index + 1}: ${title(entry.trackId)}`);
      cancel.addEventListener('click', () => { void request({type: 'cancelQueue', queueCommandId: entry.commandId}); });
      item.append(label, cancel); queueList.append(item);
    }
  }
  // A new Play sets loading synchronously. Idle/ended/closed can therefore
  // release old work without waiting for a cancelled decode or ownership promise.
  if (ownership && player && ['idle', 'ended', 'closed'].includes(state)) releaseOwnership();
}
// S17: phone commands go through the page's own controls, so FIFO, Hold, Stop and the
// current disabled state apply exactly as for a click here. Nothing DJ-specific is duplicated.
function runPhoneCommand(command: PhoneCommand): string {
  render();
  const press = (button: HTMLButtonElement, label: string): string => {
    if (button.disabled) return `ignored: ${label} is not available now`;
    button.click();
    return `pressed ${label}`;
  };
  switch (command.command) {
    case 'play': return press(buttons.play, 'Play');
    case 'stop': return press(buttons.stop, 'Stop');
    case 'next': return press(buttons['next-song'], 'Next Song');
    case 'rate': return 'ignored: rating needs the Studio set page (studio.html?pack=set)';
    case 'auto': return 'ignored: Auto needs the Studio set page (studio.html?pack=set)';
    case 'set-next': return 'ignored: choosing the next song needs the Studio set page (studio.html?pack=set)';
    case 'fx-off': return 'ignored: FX off needs the Studio set page (studio.html?pack=set)';
    case 'hold': {
      const held = dj?.snapshot().control.requested.hold ?? false;
      if (command.enabled !== undefined && command.enabled === held) return `Hold already ${held ? 'on' : 'off'}`;
      return press(buttons.hold, 'Hold');
    }
    case 'handoff':
      if (handoffInput.disabled) return 'ignored: handoff is not available now';
      if (handoffInput.value === command.mode) return `handoff already ${command.mode}`;
      handoffInput.value = command.mode;
      handoffInput.dispatchEvent(new Event('change'));
      return `handoff set to ${command.mode}`;
  }
}
const phoneButton = element<HTMLButtonElement>('phone-stream');
const phoneBackground = element<HTMLInputElement>('phone-background');
const phoneRelay = relayFromLocation(location.search);
const gate = new AudioGate(() => player?.context.resume());
const phoneStream = new PhoneStream({
  tapSource: () => { getDj(); if (!player) throw new Error('The player is not ready.'); return player; },
  run: runPhoneCommand,
  status: () => {
    render();
    const snapshotState = dj?.snapshot().player.state ?? 'idle';
    const state = gate.observe(snapshotState, player?.context.state ?? 'running') ? 'needs-click' : snapshotState;
    const text = (id: string): string => element(id).textContent ?? '';
    return {state, now: text('now-title'), next: text('next-title'), detail: text('now-detail'), status: text('status'),
      requested: text('requested-target'), execution: text('execution'), hold: dj?.snapshot().control.requested.hold ?? false,
      handoff: handoffInput.value === 'direct' || handoffInput.value === 'hybrid' || handoffInput.value === 'mix' ? handoffInput.value : null,
      canPlay: !buttons.play.disabled, canStop: !buttons.stop.disabled, canNext: !buttons['next-song'].disabled,
      canHold: !buttons.hold.disabled, canHandoff: !handoffInput.disabled, auto: false, canAuto: false};
  },
}, phoneRelay, takeRelayToken(phoneRelay), () => { renderPhoneStream(); });
function renderPhoneStream(): void {
  const view = phoneStream.snapshot();
  phoneButton.disabled = loaded === null;
  phoneButton.setAttribute('aria-pressed', String(view.enabled));
  phoneButton.textContent = view.enabled ? 'Stream to phone: on' : 'Stream to phone: off';
  setText('phone-stream-state', view.enabled
    ? `relay ${view.relay} · control ${view.control} · recorder ${view.recorder} · ${view.chunksSent} chunks sent (${Math.round(view.bytesSent / 1024)} KiB) · session ${view.sessions}${view.commands ? ` · ${view.commands} phone commands` : ''}`
    : 'Off');
  if (view.lastCommand) setText('phone-stream-detail', `Last phone command ${view.lastCommand}`);
  setText('phone-stream-error', view.error);
}
phoneButton.addEventListener('click', () => {
  if (phoneStream.enabled) phoneStream.stop(); else phoneStream.start();
  renderPhoneStream();
});
document.addEventListener('visibilitychange', () => {
  // S17 exception (opt-in): while streaming to the phone the listener is on the phone, so a
  // hidden PC tab may keep playing. Background playback remains unqualified.
  if (document.hidden && phoneStream.enabled && phoneBackground.checked) return;
  if (document.hidden && dj && ['loading', 'scheduled', 'playing'].includes(dj.snapshot().player.state)) {
    pauseReason = 'Paused because this tab became hidden. Press Resume to continue.';
    void request({type: 'transport', action: 'pause'});
  }
});
window.addEventListener('pagehide', () => {
  playbackHistory.observe(loaded?.pack ?? null, dj?.snapshot().player ?? null);
  playbackHistory.finish();
  phoneStream.stop();
  const previous = dj;
  dj = null;
  player = null;
  lastResult = null;
  // dispose gates output synchronously, before its context-close promise settles.
  void previous?.dispose().catch(() => undefined);
  releaseOwnership();
});
window.addEventListener('pageshow', () => { render(); });
async function initialize(): Promise<void> {
  try {
    if (!window.isSecureContext || !window.AudioContext || !navigator.locks || !crypto.subtle) throw new Error('Use a current browser on http://127.0.0.1 or HTTPS with Web Audio and Web Locks support.');
    if (!packChoice) throw new Error('Unknown pack. Choose S01 original, S06 imported mock or S09 real FL.');
    packInput.value = packChoice;
    const candidate = await loadBrowserPack(new URL(PACKS[packChoice].manifest, window.location.href), true);
    const route = candidate.pack.routes[0];
    const recordings = route ? [route.from, route.to].map(ref => candidate.pack.assets.find(a => a.id === ref.id && a.revision === ref.revision)) : [];
    if (!route || recordings.length !== 2 || recordings.some(r => !r?.timing)) throw new Error('The pack needs one A → B route between two timed recordings.');
    loaded = candidate;
    for (const [index, side] of (['a', 'b'] as const).entries()) {
      const asset = recordings[index]!;
      setText(`track-${side}-title`, asset.title);
      setText(`track-${side}-meta`, `${asset.timing!.bars} bars · ${asset.timing!.bpm} BPM · ${asset.eligibility}`);
    }
    const first = recordings[0]!;
    genreInput.value = first.genres[0] ?? '';
    setText('loading', `${PACKS[packChoice].label} · two recordings · ${first.timing!.bpm} BPM · ${first.key ?? 'no key'}`);
  } catch (error) {
    failed = true;
    setText('loading', 'Audio unavailable — choose another pack or fix the error and reload.');
    if (!packChoice) packInput.selectedIndex = -1;
    errorBox.textContent = message(error);
  }
  render();
}
libraryPanel = mountLibraryPanel(element('library-panel'), pageLibrary, {pack: () => loaded?.pack ?? null});
volume.addEventListener('input', () => { preferencesTouched = true; });
volume.addEventListener('change', savePreferences);
buttons.mute.addEventListener('click', savePreferences);
void restorePagePreferences(pageLibrary, () => !preferencesTouched && !dj,
  value => { volume.value = String(value.volume); initialMuted = value.muted; render(); },
  error => libraryPanel?.error(error));
void libraryPanel.refresh();
function frame(): void { render(); renderPhoneStream(); requestAnimationFrame(frame); }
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
