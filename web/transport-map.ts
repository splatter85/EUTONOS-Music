/**
 * S22 increment 1: the shared transport and tempo map of one deck (pure; no DOM, no audio, Node-testable).
 *
 * A deck that is ready for performance plays its native recording at unity speed from a known anchor:
 * `native(clock) = base.nativeFrame + clock - base.clockFrame` (output-rate frames on both sides). The grid is the
 * song's bar grid in native output-rate frames, shifted by the per-song grid nudge. Beats inside a bar are spaced
 * evenly between that bar's downbeat and the next, so a measured grid with uneven bars still maps exactly.
 *
 * Grid source order (always labelled): settled merged analysis > measured dossier grid > requested (producer BPM at
 * its first downbeat, never measured). Manual actions may use a requested grid; engine and Auto intents need a
 * measured one (later increments).
 *
 * Nothing here schedules audio or reads a timer: callers pass audio-clock frames.
 */
import type {AudioAsset} from '../src/pack-types.js';
import type {MixAnalysis} from '../src/mix-analysis.js';
import {downbeatAt, setBarGrid, type SetBarGrid} from '../src/mix-transition.js';
import type {SongDossier} from './song-dossier.js';

export const BEATS_PER_BAR = 4;
/** Every performance action is scheduled at least this far ahead on the audio clock. */
export const PERFORM_LEAD_SECONDS = 0.1;
/** Equal-power splice length of a playhead move. */
export const SPLICE_SECONDS = 0.01;
export const JUMP_BEATS = [1, 2, 4, 8, 16] as const;
export const QUANTIZE_UNITS = ['beat', 'bar', 'off'] as const;
export type QuantizeUnit = typeof QUANTIZE_UNITS[number];
/** Grid nudge step and limit. */
export const NUDGE_STEP_SECONDS = 0.005;
export const NUDGE_LIMIT_SECONDS = 0.05;
/** Same confidence limits as the set planner's measured grid. */
const MEASURED = {tempoConfidence: 0.65, downbeatConfidence: 0.65};

export type TransportGridSource = 'analysis' | 'dossier' | 'requested';
export const GRID_SOURCE_LABELS: Readonly<Record<TransportGridSource, string>> = {
  analysis: 'measured grid (song analysis)', dossier: 'measured grid (song dossier)', requested: 'requested grid (not measured)',
};
export interface TransportGrid {
  readonly source: TransportGridSource;
  readonly measured: boolean;
  /** The bar grid in native output-rate frames, before the nudge. */
  readonly bars: SetBarGrid;
  /** Grid nudge in output-rate frames (positive moves every grid line later). */
  readonly offsetFrames: number;
}
/** The measured part of a dossier, at its own seconds. */
export interface DossierGridHint {
  readonly bpm: number;
  readonly downbeatSeconds: readonly number[];
}

/** The measured grid a dossier can offer, or null when it is not confident enough. */
export function dossierGridHint(dossier: SongDossier | null | undefined): DossierGridHint | null {
  if (!dossier) return null;
  const {tempo, grid} = dossier;
  if (tempo.bpm === null || tempo.confidence < MEASURED.tempoConfidence || grid.downbeatConfidence < MEASURED.downbeatConfidence ||
    grid.beatSource !== 'measured' || grid.downbeatSeconds.length < 2) return null;
  return {bpm: tempo.bpm, downbeatSeconds: [...grid.downbeatSeconds]};
}

/**
 * Picks the grid for one song: settled analysis (when measured), then a measured dossier grid, then the requested
 * grid. `offsetFileFrames` is the per-song nudge in the audio FILE's own frames (as the hot cue store keeps it).
 */
export function resolveTransportGrid(input: {
  readonly asset: AudioAsset; readonly sampleRate: number; readonly analysis?: MixAnalysis | null;
  readonly dossier?: DossierGridHint | null; readonly offsetFileFrames?: number;
}): TransportGrid {
  const {asset, sampleRate} = input;
  const offsetFrames = Math.round((input.offsetFileFrames ?? 0) * sampleRate / asset.file.sample_rate);
  if (input.analysis) {
    const bars = setBarGrid(asset, input.analysis, sampleRate);
    if (bars.source === 'measured') return {source: 'analysis', measured: true, bars, offsetFrames};
  }
  const hint = input.dossier;
  if (hint && hint.bpm > 0 && hint.downbeatSeconds.length >= 2) {
    const barFrames = BEATS_PER_BAR * 60 * sampleRate / hint.bpm;
    const downbeats = hint.downbeatSeconds.map(s => Math.round(s * sampleRate));
    const requestedOrigin = Math.round((asset.timing?.first_downbeat_frame ?? 0) * sampleRate / asset.file.sample_rate);
    const bars: SetBarGrid = {source: 'measured', bpm: hint.bpm, barFrames, downbeats,
      firstBar: Math.max(0, Math.round((downbeats[0]! - requestedOrigin) / barFrames))};
    return {source: 'dossier', measured: true, bars, offsetFrames};
  }
  return {source: 'requested', measured: false, bars: setBarGrid(asset, null, sampleRate), offsetFrames};
}

export interface BeatPosition {
  /** Bar index on the song's own bar numbering (0 = the grid's bar 0). */
  readonly bar: number;
  /** Beat inside the bar, 0-3. */
  readonly beat: number;
  /** Fraction of the way to the next beat, 0 <= phase < 1. */
  readonly phase: number;
  /** Continuous beat count from bar 0 (bar * 4 + beat + phase). */
  readonly index: number;
}
export interface TransportAnchor {readonly clockFrame: number; readonly nativeFrame: number}

export class TransportMap {
  readonly sampleRate: number;
  readonly nativeFrames: number;
  readonly base: TransportAnchor;
  readonly grid: TransportGrid;
  constructor(input: {readonly sampleRate: number; readonly nativeFrames: number; readonly base: TransportAnchor; readonly grid: TransportGrid}) {
    const {sampleRate, nativeFrames, base, grid} = input;
    if (!(sampleRate > 0) || !Number.isSafeInteger(nativeFrames) || nativeFrames <= 0) throw new Error('Invalid transport map.');
    if (!Number.isSafeInteger(base.clockFrame) || !Number.isSafeInteger(base.nativeFrame)) throw new Error('A transport anchor uses integer frames.');
    if (!(grid.bars.barFrames > 0) || !grid.bars.downbeats.length || !Number.isSafeInteger(grid.offsetFrames)) throw new Error('Invalid transport grid.');
    this.sampleRate = sampleRate; this.nativeFrames = nativeFrames; this.base = {...base}; this.grid = grid;
  }
  get barFrames(): number { return this.grid.bars.barFrames; }
  get beatFrames(): number { return this.grid.bars.barFrames / BEATS_PER_BAR; }
  get leadFrames(): number { return Math.ceil(PERFORM_LEAD_SECONDS * this.sampleRate); }
  get spliceFrames(): number { return Math.round(SPLICE_SECONDS * this.sampleRate); }

  /** Native frame playing at an audio-clock frame. */
  sourceAt(clockFrame: number): number { return this.base.nativeFrame + clockFrame - this.base.clockFrame; }
  /** Audio-clock frame at which a native frame plays. */
  clockAt(nativeFrame: number): number { return this.base.clockFrame + nativeFrame - this.base.nativeFrame; }

  /** Downbeat of a bar in native frames, nudge included. */
  downbeat(bar: number): number { return downbeatAt(this.grid.bars, bar) + this.grid.offsetFrames; }
  /** The bar whose [downbeat, next downbeat) span contains `native`. */
  private barContaining(native: number): number {
    const first = this.grid.bars.downbeats[0]! + this.grid.offsetFrames;
    let bar = (this.grid.bars.firstBar ?? 0) + Math.floor((native - first) / this.barFrames);
    while (this.downbeat(bar) > native) bar--;
    while (this.downbeat(bar + 1) <= native) bar++;
    return bar;
  }
  /** Continuous beat count at a native frame. */
  beatIndexAt(native: number): number {
    const bar = this.barContaining(native), start = this.downbeat(bar), span = this.downbeat(bar + 1) - start;
    return bar * BEATS_PER_BAR + BEATS_PER_BAR * (native - start) / span;
  }
  /** Native frame (fractional) of a continuous beat count. */
  nativeAtBeat(index: number): number {
    const bar = Math.floor(index / BEATS_PER_BAR), start = this.downbeat(bar), span = this.downbeat(bar + 1) - start;
    return start + (index - bar * BEATS_PER_BAR) * span / BEATS_PER_BAR;
  }
  beatAt(clockFrame: number): BeatPosition {
    const index = this.beatIndexAt(this.sourceAt(clockFrame)), whole = Math.floor(index + 1e-9);
    const bar = Math.floor(whole / BEATS_PER_BAR);
    return {bar, beat: whole - bar * BEATS_PER_BAR, phase: Math.max(0, index - whole), index};
  }

  /**
   * The earliest audio-clock frame at or after `clockFrame + minLead` that falls on the grid unit (beat or bar);
   * `off` returns `clockFrame + minLead`. The native frame there is the grid line rounded to a whole frame.
   */
  nextQuantum(clockFrame: number, unit: QuantizeUnit, minLead = this.leadFrames): number {
    if (!Number.isSafeInteger(clockFrame) || !Number.isSafeInteger(minLead) || minLead < 0) throw new Error('Quantize needs integer frames.');
    const earliest = clockFrame + minLead;
    if (unit === 'off') return earliest;
    const step = unit === 'bar' ? BEATS_PER_BAR : 1;
    let line = Math.ceil(this.beatIndexAt(this.sourceAt(earliest)) / step - 1e-9) * step;
    for (;;) {
      const at = this.clockAt(Math.round(this.nativeAtBeat(line)));
      if (at >= earliest) return at;
      line += step;
    }
  }

  /** Native target of a jump of `beats` from `sourceNative`, keeping the beat phase (rounded to a whole frame). */
  jumpTarget(sourceNative: number, beats: number): number {
    if (!Number.isFinite(sourceNative) || !Number.isInteger(beats)) throw new Error('A jump needs a whole number of beats.');
    return Math.round(this.nativeAtBeat(this.beatIndexAt(sourceNative) + beats));
  }
  /** Phase difference in frames between two native frames (0 when both sit at the same place in their beats). */
  phaseErrorFrames(a: number, b: number): number {
    const fa = this.beatIndexAt(a), fb = this.beatIndexAt(b);
    let d = (fa - Math.floor(fa)) - (fb - Math.floor(fb));
    if (d > 0.5) d -= 1; if (d < -0.5) d += 1;
    return Math.abs(d) * this.beatFrames;
  }
  /** A jump target must stay inside [0, native length - 1 bar]. */
  targetInRange(native: number): boolean { return native >= 0 && native <= this.nativeFrames - Math.ceil(this.barFrames); }
}

/** Grid nudge limits in the audio FILE's own frames: the hot cue store's +-50 ms bound and a 5 ms step. */
export function nudgeStepFrames(fileRate: number): number { return Math.round(NUDGE_STEP_SECONDS * fileRate); }
