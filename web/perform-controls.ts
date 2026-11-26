/**
 * S22 increment 1: Studio's performance row for each deck (beat jump, quantize, grid nudge) and the
 * requested / prepared / audible readout. Increment 2b adds hot cue pads 1-8 (play / set / clear), slip loops,
 * beat rolls, release and the live nudge, with the loop's shadow position shown. Increment 3b adds the FX row: echo and
 * reverb throws, noise riser, impact and FX off/on through the effect rack, with the limiter state and refusals shown. Gestures go through the DJ as manual `perform` requests; this file never
 * schedules audio. The per-song grid nudge is saved through the hot cue store (PC file when the relay is connected,
 * otherwise this browser only). Listening is NOT TESTED.
 */
import {PERFORM_CUE_SLOTS, PERFORM_ECHO_DELAYS, PERFORM_LOOP_BEATS, PERFORM_RISER_BARS, PERFORM_ROLL_DIVISIONS, PERFORM_THROW_BEATS,
  type PerformAction} from '../src/control.js';
import type {AudioAsset} from '../src/pack-types.js';
import type {FxMove, PerformanceSnapshot, PreparedMove, RackSnapshot, SmallPlayer} from '../src/player.js';
import type {HotCueStore} from './hot-cue-store.js';
import {JUMP_BEATS, QUANTIZE_UNITS, type DossierGridHint, type QuantizeUnit} from './transport-map.js';

const put = (node: HTMLElement, text: string): void => { if (node.textContent !== text) node.textContent = text; };
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag); node.className = cls; if (text) node.textContent = text; return node;
};
const button = (text: string, label: string): HTMLButtonElement => {
  const b = el('button', 'chip', text); b.type = 'button'; b.setAttribute('aria-label', label); return b;
};
const QUANTIZE_TEXT: Readonly<Record<QuantizeUnit, string>> = {beat: 'next beat', bar: 'next bar', off: 'off (100 ms ahead)'};

export interface PerformControlsOptions {
  readonly host: HTMLElement;
  readonly player: () => SmallPlayer | null;
  readonly send: (action: PerformAction) => Promise<void>;
  /** Saves the per-song grid nudge; null keeps it for this page only. */
  readonly store: HotCueStore | null;
  /** A measured dossier grid for a song, when the dossier store has one. */
  readonly dossierGrid?: (asset: AudioAsset) => Promise<DossierGridHint | null>;
}

interface DeckRow {back: HTMLButtonElement; forward: HTMLButtonElement; cancel: HTMLButtonElement; earlier: HTMLButtonElement;
  later: HTMLButtonElement; audible: HTMLElement; prepared: HTMLElement;
  pads: HTMLButtonElement[]; loops: HTMLButtonElement[]; rolls: HTMLButtonElement[]; release: HTMLButtonElement;
  liveBack: HTMLButtonElement; liveAhead: HTMLButtonElement; liveReset: HTMLButtonElement; loopReadout: HTMLElement}
type CueMode = 'auto' | 'set' | 'clear';
const CUE_MODE_TEXT: Readonly<Record<CueMode, string>> = {auto: 'play (set if empty)', set: 'set at playhead', clear: 'clear'};
const beatsText = (beats: number): string => beats === 0.5 ? '½' : String(beats);
const DELAY_TEXT: Readonly<Record<number, string>> = {0.25: '1/4 beat', 0.5: '1/2 beat', 0.75: '3/4 beat', 1: '1 beat'};
const FX_NAMES: Readonly<Record<FxMove['kind'], string>> = {'echo-throw': 'Echo throw', 'reverb-throw': 'Reverb throw', riser: 'Riser', impact: 'Impact'};

/** Plain-language state of the effect rack and the master limiter. */
export function describeRack(rack: RackSnapshot | null, sampleRate: number, currentFrame: number): string {
  if (!rack) return 'Effects: not available outside a set.';
  const limiter = rack.status === 'active'
    ? `Limiter: active, ceiling ${rack.ceilingDbtp} dBTP, ${(1000 * rack.latencyFrames / sampleRate).toFixed(1)} ms delay on every path (readouts compensate it).`
    : rack.status === 'loading' ? 'Limiter: loading…' : `Limiter and effects: disabled (${rack.disabledReason ?? 'unknown'}); the dry path plays unchanged.`;
  const s = (frame: number): string => Math.max(0, (frame - currentFrame) / sampleRate).toFixed(2) + ' s';
  const list = (moves: readonly FxMove[], starts: boolean): string => moves.map(m =>
    `${FX_NAMES[m.kind]} (deck ${m.side.toUpperCase()}) ${starts ? 'starts in ' + s(m.atFrame) : 'ends in ' + s(m.endFrame)}`).join('; ');
  const leased = (Object.entries(rack.owners) as [string, string][]).filter(([, owner]) => owner === 'you').map(([slot]) => slot);
  return [limiter, rack.fxOff ? 'FX OFF: every effect is silent and new effects are refused until FX on.' : '',
    rack.prepared.length ? `Prepared: ${list(rack.prepared, true)}.` : 'Prepared: none.',
    rack.audible.length ? `Audible: ${list(rack.audible, false)}.` : 'Audible: none.',
    leased.length ? `Held by you (the DJ cannot use them until they end): ${leased.join(', ')}.` : ''].filter(Boolean).join(' ');
}

/** Plain-language description of one prepared move (seconds on the song's own timeline). */
export function describeMove(move: PreparedMove, sampleRate: number): string {
  const s = (frames: number): string => (frames / sampleRate).toFixed(2) + ' s';
  if (move.kind === 'cue') return `Cue ${(move.slot ?? 0) + 1} (${move.quantize === 'off' ? 'unquantized' : 'on the ' + move.quantize}): ${s(move.fromNative)} → ${s(move.toNative)} of the song.`;
  if (move.kind === 'loop' || move.kind === 'roll') {
    return `${move.kind === 'roll' ? `Roll 1/${Math.round(1 / move.beats)} beat` : `Loop ${beatsText(move.beats)} beat${move.beats === 1 ? '' : 's'}`} from ${s(move.fromNative)}; ` +
      `${move.released ? 'released, exits' : 'auto-exits'} at ${s(move.exitNative ?? move.fromNative)} of the song.`;
  }
  if (move.kind === 'teaser') return `Teaser ${move.beats} beats of the next song (the DJ's), resumes at ${s(move.exitNative ?? move.fromNative)} of the song.`;
  if (move.kind === 'live-nudge') return `Live nudge ${(move.offsetFrames ?? 0) > 0 ? '+' : ''}${(1000 * (move.offsetFrames ?? 0) / sampleRate).toFixed(1)} ms (speed bend, not saved).`;
  return `Jump ${move.beats > 0 ? '+' : ''}${move.beats} beat${Math.abs(move.beats) === 1 ? '' : 's'} (${move.quantize === 'off' ? 'unquantized' : 'on the ' + move.quantize}): ` +
    `${s(move.fromNative)} → ${s(move.toNative)} of the song.`;
}

export class PerformControls {
  private readonly rows = new Map<'a' | 'b', DeckRow>();
  private readonly beats: HTMLSelectElement;
  private readonly quantize: HTMLSelectElement;
  private readonly requested: HTMLElement;
  private readonly cueMode: HTMLSelectElement;
  private readonly cueSnap: HTMLSelectElement;
  /** Songs (by file hash) whose stored nudge / dossier grid was already handed to the player. */
  private readonly loadedOffsets = new Set<string>();
  private readonly askedDossiers = new Set<string>();
  private playerSeen: SmallPlayer | null = null;
  /** Increment 3b: the FX row. */
  private readonly fx: {deck: HTMLSelectElement; delay: HTMLSelectElement; beats: HTMLSelectElement; bars: HTMLSelectElement;
    quantize: HTMLSelectElement; echo: HTMLButtonElement; reverb: HTMLButtonElement; riser: HTMLButtonElement; impact: HTMLButtonElement;
    off: HTMLButtonElement; status: HTMLElement};

  constructor(private readonly options: PerformControlsOptions) {
    const {host} = options;
    const top = el('div', 'set-controls');
    const beatsLabel = el('label', '', 'Jump size');
    this.beats = el('select'); this.beats.id = 'perform-beats'; this.beats.autocomplete = 'off';
    for (const n of JUMP_BEATS) { const o = el('option', '', `${n} beat${n === 1 ? '' : 's'}`); o.value = String(n); o.selected = n === 4; this.beats.append(o); }
    beatsLabel.append(this.beats);
    const quantizeLabel = el('label', '', 'Quantize');
    this.quantize = el('select'); this.quantize.id = 'perform-quantize'; this.quantize.autocomplete = 'off';
    for (const unit of QUANTIZE_UNITS) { const o = el('option', '', QUANTIZE_TEXT[unit]); o.value = unit; o.selected = unit === 'beat'; this.quantize.append(o); }
    quantizeLabel.append(this.quantize);
    const modeLabel = el('label', '', 'Cue pads');
    this.cueMode = el('select'); this.cueMode.id = 'perform-cue-mode'; this.cueMode.autocomplete = 'off';
    for (const mode of ['auto', 'set', 'clear'] as const) { const o = el('option', '', CUE_MODE_TEXT[mode]); o.value = mode; this.cueMode.append(o); }
    modeLabel.append(this.cueMode);
    const snapLabel = el('label', '', 'Cue snap');
    this.cueSnap = el('select'); this.cueSnap.id = 'perform-cue-snap'; this.cueSnap.autocomplete = 'off';
    for (const snap of ['beat', 'bar', 'none'] as const) { const o = el('option', '', snap === 'none' ? 'none' : `nearest ${snap}`); o.value = snap; this.cueSnap.append(o); }
    snapLabel.append(this.cueSnap);
    top.append(beatsLabel, quantizeLabel, modeLabel, snapLabel);
    host.append(top);
    for (const side of ['a', 'b'] as const) {
      const name = 'Deck ' + side.toUpperCase();
      const line = el('div', 'set-controls perform-row'); line.id = `perform-${side}`;
      const back = button('Jump back', `${name} jump back`), forward = button('Jump forward', `${name} jump forward`);
      const cancel = button('Cancel jump', `${name} cancel the prepared jump`);
      const earlier = button('Grid −5 ms', `${name} move the grid 5 ms earlier`), later = button('Grid +5 ms', `${name} move the grid 5 ms later`);
      back.id = `perform-${side}-back`; forward.id = `perform-${side}-forward`; cancel.id = `perform-${side}-cancel`;
      earlier.id = `perform-${side}-earlier`; later.id = `perform-${side}-later`;
      const jumpBy = (sign: 1 | -1): PerformAction => ({kind: 'jump', side, beats: sign * Number(this.beats.value), quantize: this.quantize.value as QuantizeUnit});
      back.addEventListener('click', () => { void options.send(jumpBy(-1)); });
      forward.addEventListener('click', () => { void options.send(jumpBy(1)); });
      cancel.addEventListener('click', () => { void options.send({kind: 'cancel', side}); });
      earlier.addEventListener('click', () => { void this.nudge(side, -1); });
      later.addEventListener('click', () => { void this.nudge(side, 1); });
      const audible = el('span', 'dim'); audible.id = `perform-${side}-audible`; audible.setAttribute('role', 'status');
      const prepared = el('span', 'dim'); prepared.id = `perform-${side}-prepared`;
      line.append(el('strong', '', name), back, forward, cancel, earlier, later);
      const readout = el('p', 'dim perform-readout'); readout.append(audible, document.createTextNode(' '), prepared);
      // Increment 2b: hot cue pads, slip loops, beat rolls, release and the live nudge.
      const cueLine = el('div', 'set-controls perform-row perform-pads'); cueLine.id = `perform-${side}-cues`;
      const pads = Array.from({length: PERFORM_CUE_SLOTS}, (_, slot) => {
        const pad = button(String(slot + 1), `${name} hot cue ${slot + 1}`); pad.id = `perform-${side}-cue-${slot + 1}`;
        pad.addEventListener('click', () => { void this.pad(side, slot); });
        return pad;
      });
      cueLine.append(el('strong', '', 'Cues'), ...pads);
      const loopLine = el('div', 'set-controls perform-row'); loopLine.id = `perform-${side}-loops`;
      const loops = PERFORM_LOOP_BEATS.map(beats => {
        const b = button(`Loop ${beatsText(beats)}`, `${name} slip loop of ${beats} beat${beats === 1 ? '' : 's'}`);
        b.id = `perform-${side}-loop-${String(beats).replace('.', '_')}`; b.setAttribute('aria-pressed', 'false');
        b.addEventListener('click', () => { void this.toggleLoop(side, {kind: 'loop', side, beats, quantize: this.quantize.value as QuantizeUnit}); });
        return b;
      });
      const rolls = PERFORM_ROLL_DIVISIONS.map(division => {
        const b = button(`Roll 1/${division}`, `${name} beat roll of 1/${division} beat`);
        b.id = `perform-${side}-roll-${division}`; b.setAttribute('aria-pressed', 'false');
        b.addEventListener('click', () => { void this.toggleLoop(side, {kind: 'roll', side, division}); });
        return b;
      });
      const release = button('Release', `${name} release the loop or roll on its next line`); release.id = `perform-${side}-release`;
      release.addEventListener('click', () => { void options.send({kind: 'release', side}); });
      const liveBack = button('Nudge −5 ms', `${name} live nudge 5 ms back`), liveAhead = button('Nudge +5 ms', `${name} live nudge 5 ms ahead`);
      const liveReset = button('Nudge reset', `${name} undo the live nudge`);
      liveBack.id = `perform-${side}-live-back`; liveAhead.id = `perform-${side}-live-ahead`; liveReset.id = `perform-${side}-live-reset`;
      liveBack.addEventListener('click', () => { void options.send({kind: 'live-nudge', side, steps: -1}); });
      liveAhead.addEventListener('click', () => { void options.send({kind: 'live-nudge', side, steps: 1}); });
      liveReset.addEventListener('click', () => { void options.send({kind: 'live-nudge-reset', side}); });
      loopLine.append(el('strong', '', 'Loop'), ...loops, ...rolls, release, liveBack, liveAhead, liveReset);
      const loopReadout = el('p', 'dim perform-readout'); loopReadout.id = `perform-${side}-loop-readout`; loopReadout.setAttribute('role', 'status');
      host.append(line, cueLine, loopLine, readout, loopReadout);
      this.rows.set(side, {back, forward, cancel, earlier, later, audible, prepared, pads, loops, rolls, release, liveBack, liveAhead, liveReset, loopReadout});
    }
    this.fx = this.buildFxRow(host);
    this.requested = el('p', 'dim'); this.requested.id = 'perform-requested'; this.requested.setAttribute('role', 'status');
    host.append(this.requested);
  }

  /** Increment 3b: echo / reverb throws, riser, impact and FX off, synced to the chosen deck's grid. */
  private buildFxRow(host: HTMLElement): PerformControls['fx'] {
    const select = (id: string, label: string, options: readonly (readonly [string, string])[], chosen: string): [HTMLLabelElement, HTMLSelectElement] => {
      const wrap = el('label', '', label), node = el('select'); node.id = id; node.autocomplete = 'off';
      for (const [value, text] of options) { const o = el('option', '', text); o.value = value; o.selected = value === chosen; node.append(o); }
      wrap.append(node); return [wrap, node];
    };
    const [deckL, deck] = select('perform-fx-deck', 'Sync to', [['a', 'Deck A'], ['b', 'Deck B']], 'a');
    const [delayL, delay] = select('perform-fx-delay', 'Echo delay', PERFORM_ECHO_DELAYS.map(d => [String(d), DELAY_TEXT[d]!] as const), '0.75');
    const [beatsL, beats] = select('perform-fx-beats', 'Throw length', PERFORM_THROW_BEATS.map(b => [String(b), `${b} beat${b === 1 ? '' : 's'}`] as const), '2');
    const [barsL, bars] = select('perform-fx-riser-bars', 'Riser length', PERFORM_RISER_BARS.map(b => [String(b), `${b} bars`] as const), '4');
    const [quantL, quantize] = select('perform-fx-quantize', 'FX quantize', [['beat', 'next beat'], ['bar', 'next bar']], 'bar');
    const settings = el('div', 'set-controls perform-row perform-fx'); settings.id = 'perform-fx-settings';
    settings.append(el('strong', '', 'FX'), deckL, delayL, beatsL, barsL, quantL);
    const echo = button('Echo throw', 'Echo throw on the chosen deck'), reverb = button('Reverb throw', 'Reverb throw on the chosen deck');
    const riser = button('Riser', 'Noise riser ending on a downbeat'), impact = button('Impact', 'Impact on the next beat or bar');
    const off = button('FX off', 'Turn every effect off within 50 ms'); off.setAttribute('aria-pressed', 'false');
    echo.id = 'perform-fx-echo'; reverb.id = 'perform-fx-reverb'; riser.id = 'perform-fx-riser'; impact.id = 'perform-fx-impact'; off.id = 'perform-fx-off';
    const side = (): 'a' | 'b' => deck.value === 'b' ? 'b' : 'a', q = (): 'beat' | 'bar' => quantize.value === 'beat' ? 'beat' : 'bar';
    echo.addEventListener('click', () => { void this.options.send({kind: 'echo-throw', side: side(), beats: Number(beats.value), delay: Number(delay.value), quantize: q()}); });
    reverb.addEventListener('click', () => { void this.options.send({kind: 'reverb-throw', side: side(), beats: Number(beats.value), quantize: q()}); });
    riser.addEventListener('click', () => { void this.options.send({kind: 'riser', side: side(), bars: Number(bars.value)}); });
    impact.addEventListener('click', () => { void this.options.send({kind: 'impact', side: side(), quantize: q()}); });
    off.addEventListener('click', () => { void this.options.send({kind: off.getAttribute('aria-pressed') === 'true' ? 'fx-on' : 'fx-off'}); });
    const buttons = el('div', 'set-controls perform-row perform-fx'); buttons.id = 'perform-fx';
    buttons.append(echo, reverb, riser, impact, off);
    const status = el('p', 'dim perform-readout'); status.id = 'perform-fx-status'; status.setAttribute('role', 'status');
    host.append(settings, buttons, status);
    return {deck, delay, beats, bars, quantize, echo, reverb, riser, impact, off, status};
  }

  private renderFx(perf: PerformanceSnapshot | null, sampleRate: number, currentFrame: number): void {
    const rack = perf?.rack ?? null, fx = this.fx, active = rack?.status === 'active';
    const deckPlaying = !!perf?.audible.some(d => d.side === (fx.deck.value === 'b' ? 'b' : 'a'));
    const can = active && !rack!.fxOff && deckPlaying;
    fx.echo.disabled = !can; fx.reverb.disabled = !can; fx.riser.disabled = !can; fx.impact.disabled = !can;
    fx.off.disabled = !active;
    const off = !!rack?.fxOff;
    fx.off.setAttribute('aria-pressed', String(off)); put(fx.off, off ? 'FX on' : 'FX off');
    put(fx.status, describeRack(rack, sampleRate, currentFrame));
  }

  /** The hash of the song on a deck, if any. */
  private deckSha(side: 'a' | 'b'): string | null {
    const player = this.options.player(), id = player?.deckSnapshot()?.[side].assetId;
    return id ? player!.setSongs().find(a => a.id === id)?.file.sha256 ?? null : null;
  }
  /** A cue pad: play the cue (quantized like a jump), set it at the playhead (snapped), or clear it. */
  private async pad(side: 'a' | 'b', slot: number): Promise<void> {
    const sha = this.deckSha(side), stored = sha ? this.options.store?.get(sha)?.slots.some(s => s.slot === slot) ?? false : false;
    const mode = this.cueMode.value as CueMode;
    if (mode === 'clear') await this.options.send({kind: 'cue-clear', side, slot});
    else if (mode === 'set' || !stored) await this.options.send({kind: 'cue-set', side, slot, snap: this.cueSnap.value as 'beat' | 'bar' | 'none'});
    else await this.options.send({kind: 'cue-trigger', side, slot, quantize: this.quantize.value as QuantizeUnit});
  }
  /** A loop / roll button engages it, or releases it when that same loop or roll is the active one. */
  private async toggleLoop(side: 'a' | 'b', action: PerformAction & {kind: 'loop' | 'roll'}): Promise<void> {
    const audible = this.options.player()?.snapshot().performance.audible.find(d => d.side === side);
    const loop = audible?.loop;
    const same = loop && loop.kind === action.kind && (action.kind === 'loop' ? loop.beats === action.beats : Math.abs(loop.beats - 1 / action.division) < 1e-12);
    await this.options.send(same ? {kind: 'release', side} : action);
  }

  private async nudge(side: 'a' | 'b', steps: -1 | 1): Promise<void> {
    await this.options.send({kind: 'nudge', side, steps});
    const player = this.options.player(), deck = player?.deckSnapshot()?.[side];
    const asset = deck?.assetId ? player!.setSongs().find(a => a.id === deck.assetId) : undefined;
    if (!player || !asset || !this.options.store) return;
    const sha = asset.file.sha256, frames = player.gridOffsetOf(sha);
    if ((this.options.store.get(sha)?.gridOffsetFrames ?? 0) !== frames) await this.options.store.setGridOffset(sha, frames).catch(() => undefined);
  }

  /** Hands stored nudges and measured dossier grids of the decks' songs to the player once per song. */
  private feed(player: SmallPlayer): void {
    if (player !== this.playerSeen) { this.playerSeen = player; this.loadedOffsets.clear(); this.askedDossiers.clear(); }
    if (player.hotCueStore !== this.options.store) player.setHotCueStore(this.options.store);
    const decks = player.deckSnapshot();
    for (const side of ['a', 'b'] as const) {
      const id = decks?.[side].assetId;
      const asset = id ? player.setSongs().find(a => a.id === id) : undefined;
      if (!asset) continue;
      const sha = asset.file.sha256;
      if (!this.loadedOffsets.has(sha)) {
        this.loadedOffsets.add(sha);
        const stored = this.options.store?.get(sha)?.gridOffsetFrames;
        if (stored !== undefined) player.setGridOffset(sha, stored);
      }
      if (this.options.dossierGrid && !this.askedDossiers.has(sha)) {
        this.askedDossiers.add(sha);
        void this.options.dossierGrid(asset).then(hint => { if (hint && this.options.player() === player) player.setDossierGrid(sha, hint); }).catch(() => undefined);
      }
    }
  }

  render(): void {
    const player = this.options.player();
    if (player) this.feed(player);
    const snap = player?.snapshot(), perf: PerformanceSnapshot | null = snap?.performance ?? null;
    for (const side of ['a', 'b'] as const) {
      const row = this.rows.get(side)!, audible = perf?.audible.find(d => d.side === side), prepared = perf?.prepared.find(m => m.side === side);
      const ready = !!audible && audible.notReady === null && !prepared;
      row.back.disabled = !ready; row.forward.disabled = !ready;
      row.cancel.disabled = !prepared;
      row.earlier.disabled = !audible; row.later.disabled = !audible;
      const sha = audible ? this.deckSha(side) : null, slots = sha ? this.options.store?.get(sha)?.slots ?? [] : [];
      row.pads.forEach((pad, slot) => {
        const cue = slots.find(c => c.slot === slot);
        pad.disabled = !audible || !this.options.store;
        pad.classList.toggle('cue-set', !!cue);
        pad.title = cue && snap ? `Cue ${slot + 1} at ${(cue.frame / (player!.setSongs().find(a => a.id === audible!.assetId)?.file.sample_rate ?? snap.sampleRate)).toFixed(2)} s (${cue.snap})` : `Cue ${slot + 1} empty`;
      });
      const loop = audible?.loop ?? null, preparedLoop = prepared && (prepared.kind === 'loop' || prepared.kind === 'roll') ? prepared : null;
      const engagedOrPrepared = loop ?? preparedLoop;
      PERFORM_LOOP_BEATS.forEach((beats, i) => {
        const on = engagedOrPrepared?.kind === 'loop' && engagedOrPrepared.beats === beats;
        row.loops[i]!.setAttribute('aria-pressed', String(on)); row.loops[i]!.disabled = !audible || (!on && (!ready || !!loop));
      });
      PERFORM_ROLL_DIVISIONS.forEach((division, i) => {
        const on = !!engagedOrPrepared && engagedOrPrepared.kind === 'roll' && Math.abs(engagedOrPrepared.beats - 1 / division) < 1e-12;
        row.rolls[i]!.setAttribute('aria-pressed', String(on)); row.rolls[i]!.disabled = !audible || (!on && (!ready || !!loop));
      });
      row.release.disabled = !engagedOrPrepared;
      row.liveBack.disabled = !ready; row.liveAhead.disabled = !ready; row.liveReset.disabled = !ready || !audible?.liveNudgeMs;
      const sec = (frames: number): string => snap ? (frames / snap.sampleRate).toFixed(2) + ' s' : '';
      put(row.loopReadout, loop && snap ? `${loop.kind === 'roll' ? 'Roll' : 'Loop'} ${loop.kind === 'roll' ? `1/${Math.round(1 / loop.beats)}` : beatsText(loop.beats)} beat playing at ${sec(loop.audibleNative)}` +
        ` · shadow ${sec(loop.shadowNative)} (where the song would be) · ${loop.released ? 'released, exits' : 'auto-exits'} in ${Math.max(0, (loop.exitFrame - snap.currentFrame) / snap.sampleRate).toFixed(2)} s` +
        ` · live nudge ${audible!.liveNudgeMs > 0 ? '+' : ''}${audible!.liveNudgeMs.toFixed(1)} ms`
        : audible ? `No loop. Live nudge ${audible.liveNudgeMs > 0 ? '+' : ''}${audible.liveNudgeMs.toFixed(1)} ms (memory only, never saved).` : '');
      put(row.audible, audible ? `Audible: bar ${audible.beat.bar + 1}, beat ${audible.beat.beat + 1} · ${audible.gridLabel}` +
        ` · grid nudge ${audible.gridOffsetMs > 0 ? '+' : ''}${audible.gridOffsetMs.toFixed(1)} ms` +
        (audible.notReady ? ` · jump unavailable: ${audible.notReady}` : '') : 'Audible: nothing playing on this deck.');
      put(row.prepared, prepared && snap ? `Prepared: ${describeMove(prepared, snap.sampleRate)} Fires in ${Math.max(0, (prepared.atFrame - snap.currentFrame) / snap.sampleRate).toFixed(2)} s.`
        : audible?.lastMove && snap ? `Last move: ${describeMove(audible.lastMove, snap.sampleRate)}` : 'Prepared: none.');
    }
    this.renderFx(perf, snap?.sampleRate ?? 48000, snap?.currentFrame ?? 0);
    const req = perf?.requested;
    put(this.requested, req ? `Requested: ${req.action.kind}${'side' in req.action ? ` on deck ${req.action.side.toUpperCase()}` : ''} — ${req.status}. ${req.reason}`
      : 'Requested: none yet. Jumps land on the chosen grid line at least 100 ms ahead; refusals are shown here. Listening is NOT TESTED.');
  }
}
