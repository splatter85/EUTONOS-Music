import assert from 'node:assert/strict';
import test from 'node:test';
import type {AudioAsset} from '../src/pack-types.js';
import type {MixAnalysis} from '../src/mix-analysis.js';
import {CONTROL_VERSION, ControlContract, validPerformAction, type ControlRequest} from '../src/control.js';
import {BEATS_PER_BAR, dossierGridHint, GRID_SOURCE_LABELS, JUMP_BEATS, nudgeStepFrames, resolveTransportGrid, TransportMap,
  type TransportGrid} from '../web/transport-map.js';
import type {SongDossier} from '../web/song-dossier.js';

const RATE = 48000;
function asset(bpm: number, firstDownbeat = 0, fileRate = RATE, seconds = 120): AudioAsset {
  return {id: `song-${bpm}`, revision: 1, title: 'Song', source_kind: 'recording',
    file: {path: 'song.wav', sha256: 'a'.repeat(64), sample_rate: fileRate, channels: 2, frames: seconds * fileRate},
    timing: {bpm, first_downbeat_frame: firstDownbeat}} as unknown as AudioAsset;
}
/** A measured grid whose bars are slightly uneven (as a real analysis grid is). */
function measuredAnalysis(bpm: number, bars: number, origin: number): MixAnalysis {
  const barFrames = 4 * 60 * RATE / bpm, downbeatFrames: number[] = [];
  for (let i = 0; i < bars; i++) downbeatFrames.push(Math.round(origin + i * barFrames + (i % 3 === 1 ? 37 : i % 3 === 2 ? -23 : 0)));
  return {tempo: {bpm, confidence: 0.9}, structure: {downbeatConfidence: 0.9, downbeatFrames}} as unknown as MixAnalysis;
}
const map = (grid: TransportGrid, nativeFrames = 120 * RATE, base = {clockFrame: 1_000_000, nativeFrame: 500_000}): TransportMap =>
  new TransportMap({sampleRate: RATE, nativeFrames, base, grid});

test('grid source order: settled analysis, then a measured dossier grid, then requested; always labelled', () => {
  const song = asset(124, 1200);
  const analysis = measuredAnalysis(124, 40, 1500);
  assert.equal(resolveTransportGrid({asset: song, sampleRate: RATE, analysis}).source, 'analysis');
  const hint = {bpm: 124, downbeatSeconds: [0.05, 0.05 + 240 / 124, 0.05 + 480 / 124]};
  const viaDossier = resolveTransportGrid({asset: song, sampleRate: RATE, analysis: null, dossier: hint});
  assert.equal(viaDossier.source, 'dossier');
  assert.equal(viaDossier.measured, true);
  assert.equal(viaDossier.bars.downbeats[0], Math.round(0.05 * RATE));
  const lowConfidence = {...analysis, tempo: {bpm: 124, confidence: 0.3}} as MixAnalysis;
  assert.equal(resolveTransportGrid({asset: song, sampleRate: RATE, analysis: lowConfidence, dossier: hint}).source, 'dossier');
  const requested = resolveTransportGrid({asset: song, sampleRate: RATE, analysis: lowConfidence});
  assert.equal(requested.source, 'requested');
  assert.equal(requested.measured, false);
  assert.match(GRID_SOURCE_LABELS.requested, /not measured/);
  // The per-song nudge is kept in FILE frames and converted to the output rate.
  assert.equal(resolveTransportGrid({asset: asset(124, 0, 44100), sampleRate: RATE, offsetFileFrames: 441}).offsetFrames, 480);
});

test('a dossier offers a grid only when its tempo and downbeats are measured and confident', () => {
  const dossier = {tempo: {bpm: 128, confidence: 0.9}, grid: {beatSource: 'measured', downbeatConfidence: 0.8, downbeatSeconds: [0.1, 1.975]}} as unknown as SongDossier;
  assert.deepEqual(dossierGridHint(dossier), {bpm: 128, downbeatSeconds: [0.1, 1.975]});
  assert.equal(dossierGridHint({...dossier, grid: {...dossier.grid, beatSource: 'requested'}} as SongDossier), null);
  assert.equal(dossierGridHint({...dossier, tempo: {bpm: 128, confidence: 0.4}} as SongDossier), null);
  assert.equal(dossierGridHint({...dossier, grid: {...dossier.grid, downbeatSeconds: [0.1]}} as SongDossier), null);
  assert.equal(dossierGridHint(null), null);
});

test('source and clock maps are exact inverses around the anchor', () => {
  const m = map(resolveTransportGrid({asset: asset(120), sampleRate: RATE}));
  for (const clock of [1_000_000, 1_000_001, 1_234_567, 999_000]) assert.equal(m.clockAt(m.sourceAt(clock)), clock);
  assert.equal(m.sourceAt(1_000_000), 500_000);
  assert.equal(m.beatFrames, 24000);
  const pos = m.beatAt(m.clockAt(4 * 96000 + 2 * 24000 + 12000));
  assert.deepEqual({bar: pos.bar, beat: pos.beat}, {bar: 4, beat: 2});
  assert.ok(Math.abs(pos.phase - 0.5) < 1e-9);
});

test('beat jumps keep the beat phase within one frame on requested and measured grids', () => {
  const grids: TransportGrid[] = [
    resolveTransportGrid({asset: asset(120), sampleRate: RATE}),
    resolveTransportGrid({asset: asset(127.3, 777), sampleRate: RATE}),
    resolveTransportGrid({asset: asset(124, 1200), sampleRate: RATE, analysis: measuredAnalysis(124, 60, 1500)}),
    resolveTransportGrid({asset: asset(124, 1200), sampleRate: RATE, analysis: measuredAnalysis(124, 60, 1500), offsetFileFrames: 960}),
  ];
  for (const grid of grids) {
    const m = map(grid);
    for (const source of [200_000, 431_111, 1_000_003, 2_000_000]) {
      for (const beats of JUMP_BEATS) for (const sign of [1, -1]) {
        const target = m.jumpTarget(source, sign * beats);
        assert.ok(m.phaseErrorFrames(source, target) <= 1, `${grid.source} ${source} ${sign * beats}: ${m.phaseErrorFrames(source, target)}`);
        const moved = m.beatIndexAt(target) - m.beatIndexAt(source);
        assert.ok(Math.abs(moved - sign * beats) <= 1 / m.beatFrames + 1e-9, `${grid.source}: moved ${moved} beats`);
      }
    }
  }
});

test('nextQuantum lands on the grid at least the lead ahead; off is exactly the lead', () => {
  const m = map(resolveTransportGrid({asset: asset(126.5, 333), sampleRate: RATE, analysis: measuredAnalysis(126.5, 60, 900)}));
  for (const now of [1_000_000, 1_004_799, 1_020_000, 1_100_000]) {
    for (const unit of ['beat', 'bar'] as const) {
      const at = m.nextQuantum(now, unit);
      assert.ok(at >= now + m.leadFrames, `${unit} at ${at} < ${now} + lead`);
      const index = m.beatIndexAt(m.sourceAt(at)), step = unit === 'bar' ? BEATS_PER_BAR : 1;
      const line = Math.round(index / step) * step;
      assert.ok(Math.abs(m.nativeAtBeat(line) - m.sourceAt(at)) <= 0.5, `${unit}: off grid by ${m.nativeAtBeat(line) - m.sourceAt(at)}`);
      // Nothing on that grid unit lies between the earliest allowed frame and the chosen one.
      const previous = m.clockAt(Math.round(m.nativeAtBeat(line - step)));
      assert.ok(previous < now + m.leadFrames);
    }
    assert.equal(m.nextQuantum(now, 'off'), now + m.leadFrames);
  }
  // A frame exactly on the line at the lead boundary is taken.
  const g = map(resolveTransportGrid({asset: asset(120), sampleRate: RATE}), 120 * RATE, {clockFrame: 0, nativeFrame: 0});
  assert.equal(g.nextQuantum(24000 - g.leadFrames, 'beat'), 24000);
  assert.equal(g.nextQuantum(24000 - g.leadFrames + 1, 'beat'), 48000);
  assert.throws(() => g.nextQuantum(0.5, 'beat'), /integer/);
});

test('jump targets stay inside [0, native length - 1 bar]', () => {
  const m = map(resolveTransportGrid({asset: asset(120), sampleRate: RATE}), 10 * RATE);
  assert.equal(m.targetInRange(0), true);
  assert.equal(m.targetInRange(-1), false);
  assert.equal(m.targetInRange(10 * RATE - 96000), true);
  assert.equal(m.targetInRange(10 * RATE - 96000 + 1), false);
  assert.throws(() => m.jumpTarget(1000, 1.5), /whole number/);
  assert.equal(nudgeStepFrames(44100), 221);
  assert.equal(nudgeStepFrames(48000), 240);
});

test('perform control requests: strict shape, manual only, revision bumps', () => {
  const ok = [{kind: 'jump', side: 'a', beats: -16, quantize: 'bar'}, {kind: 'jump', side: 'b', beats: 1, quantize: 'off'},
    {kind: 'cancel', side: 'a'}, {kind: 'nudge', side: 'b', steps: -1}];
  for (const action of ok) assert.equal(validPerformAction(action), true, JSON.stringify(action));
  const bad = [null, [], {kind: 'jump', side: 'a', beats: 3, quantize: 'bar'}, {kind: 'jump', side: 'a', beats: 1.5, quantize: 'beat'},
    {kind: 'jump', side: 'c', beats: 1, quantize: 'beat'}, {kind: 'jump', side: 'a', beats: 1, quantize: 'phrase'},
    {kind: 'jump', side: 'a', beats: 1, quantize: 'beat', extra: 1}, {kind: 'nudge', side: 'a', steps: 2}, {kind: 'cancel', side: 'a', beats: 1},
    {kind: 'loop', side: 'a'}];
  for (const action of bad) assert.equal(validPerformAction(action), false, JSON.stringify(action));
  const contract = new ControlContract({tracks: [{id: 't', available: true}], genres: []}, 0);
  const request = (source: 'manual' | 'automation', action: unknown, id: string): ControlRequest =>
    ({schemaVersion: CONTROL_VERSION, commandId: id, expectedRevision: contract.snapshot().revision, source, type: 'perform', action}) as ControlRequest;
  const before = contract.snapshot().revision;
  assert.equal(contract.accept(request('manual', ok[0], 'p1')).status, 'accepted');
  assert.equal(contract.snapshot().revision, before + 1);
  const auto = contract.accept(request('automation', ok[0], 'p2'));
  assert.equal(auto.status, 'rejected');
  assert.equal(auto.status === 'rejected' && auto.code, 'manual-only');
  const invalid = contract.accept(request('manual', bad[2], 'p3'));
  assert.equal(invalid.status === 'rejected' && invalid.code, 'invalid-request');
});
