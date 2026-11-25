/**
 * S22 increment 1: Studio's performance row for each deck (beat jump, quantize, grid nudge) and the
 * requested / prepared / audible readout. Gestures go through the DJ as manual `perform` requests; this file never
 * schedules audio. The per-song grid nudge is saved through the hot cue store (PC file when the relay is connected,
 * otherwise this browser only). Listening is NOT TESTED.
 */
import type {PerformAction} from '../src/control.js';
import type {AudioAsset} from '../src/pack-types.js';
import type {PerformanceSnapshot, PreparedMove, SmallPlayer} from '../src/player.js';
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
  later: HTMLButtonElement; audible: HTMLElement; prepared: HTMLElement}

/** Plain-language description of one prepared move (seconds on the song's own timeline). */
export function describeMove(move: PreparedMove, sampleRate: number): string {
  const s = (frames: number): string => (frames / sampleRate).toFixed(2) + ' s';
  return `Jump ${move.beats > 0 ? '+' : ''}${move.beats} beat${Math.abs(move.beats) === 1 ? '' : 's'} (${move.quantize === 'off' ? 'unquantized' : 'on the ' + move.quantize}): ` +
    `${s(move.fromNative)} → ${s(move.toNative)} of the song.`;
}

export class PerformControls {
  private readonly rows = new Map<'a' | 'b', DeckRow>();
  private readonly beats: HTMLSelectElement;
  private readonly quantize: HTMLSelectElement;
  private readonly requested: HTMLElement;
  /** Songs (by file hash) whose stored nudge / dossier grid was already handed to the player. */
  private readonly loadedOffsets = new Set<string>();
  private readonly askedDossiers = new Set<string>();
  private playerSeen: SmallPlayer | null = null;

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
    top.append(beatsLabel, quantizeLabel);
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
      host.append(line, readout);
      this.rows.set(side, {back, forward, cancel, earlier, later, audible, prepared});
    }
    this.requested = el('p', 'dim'); this.requested.id = 'perform-requested'; this.requested.setAttribute('role', 'status');
    host.append(this.requested);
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
      put(row.audible, audible ? `Audible: bar ${audible.beat.bar + 1}, beat ${audible.beat.beat + 1} · ${audible.gridLabel}` +
        ` · grid nudge ${audible.gridOffsetMs > 0 ? '+' : ''}${audible.gridOffsetMs.toFixed(1)} ms` +
        (audible.notReady ? ` · jump unavailable: ${audible.notReady}` : '') : 'Audible: nothing playing on this deck.');
      put(row.prepared, prepared && snap ? `Prepared: ${describeMove(prepared, snap.sampleRate)} Fires in ${Math.max(0, (prepared.atFrame - snap.currentFrame) / snap.sampleRate).toFixed(2)} s.`
        : audible?.lastMove && snap ? `Last move: ${describeMove(audible.lastMove, snap.sampleRate)}` : 'Prepared: none.');
    }
    const req = perf?.requested;
    put(this.requested, req ? `Requested: ${req.action.kind} on deck ${req.action.side.toUpperCase()} — ${req.status}. ${req.reason}`
      : 'Requested: none yet. Jumps land on the chosen grid line at least 100 ms ahead; refusals are shown here. Listening is NOT TESTED.');
  }
}
