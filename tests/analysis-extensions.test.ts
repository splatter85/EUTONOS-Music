import assert from 'node:assert/strict';
import test from 'node:test';
import {analyzeMixAudio, type CueBarFeatures, type EnergyPoint} from '../src/mix-analysis.js';
import {barLoudness, drumlessBars, lowBandShare, measureBarWindow, phaseEvidence, songEdges} from '../web/mix-analysis-extensions.js';
import {labelSongStructure} from '../web/mix-structure.js';
import {buildSongDossier, isCurrentFor, parseSongDossier, SONG_DOSSIER_LIMITS} from '../web/song-dossier.js';
import {identity, sampleAnalysis} from './helpers/dossier-fixtures.js';
import {makeMixFixture} from './helpers/mix-fixtures.js';

const bar = (frame: number, endFrame: number): CueBarFeatures => ({frame, endFrame, lowOnsets: 0, rms: 0,
  midFlux: 0, highFlux: 0, harmonicEnergy: 0, chroma: Array<number>(12).fill(0)});
const context = {identity: identity(17), channels: 1 as const, analysisMs: 1, at: '2026-11-18T00:00:00Z'};

test('continuous K-weighted bar power and LR4 low-band share match sine and stereo references', () => {
  assert.equal(barLoudness(1, 1), -0.691);
  assert.equal(barLoudness(Number.MIN_VALUE, 48000), null);
  assert.equal(lowBandShare(1, 4), 0.25);
  assert.equal(lowBandShare(0, 0), null);
  const rate = 48000;
  function tone(hz: number, stereo = false) {
    const left = Float32Array.from({length: rate * 2}, (_, i) => 0.5 * Math.sin(2 * Math.PI * hz * i / rate));
    const channels = stereo ? [left, Float32Array.from(left, x => -x)] : [left];
    return measureBarWindow({sampleRate: rate, channels}, [bar(rate, 2 * rate)], []).bars[0]!.measurement!;
  }
  // 1 kHz full-scale sine is approximately -3 LUFS. A half-amplitude sine is 6.0206 LU lower.
  const mono = tone(1000), stereo = tone(1000, true);
  assert.ok(Math.abs(mono.lufs! + 9.02) < 0.05, String(mono.lufs));
  assert.ok(Math.abs(stereo.lufs! - mono.lufs! - 10 * Math.log10(2)) < 0.00001);
  // At the LR4 crossover two -3 dB stages give one-quarter power. The 20 Hz HP passes 160 Hz.
  assert.ok(Math.abs(tone(160).lowShare! - 0.25) < 0.0003);
  assert.ok(Math.abs(tone(160, true).lowShare! - tone(160).lowShare!) < 1e-8);
  assert.ok(mono.lowShare! < 0.00001);
});

test('native song edges require coverage reaching the physical edge and a sustained fade', () => {
  const point = (v: number, i: number): EnergyPoint => ({startFrame: i * 2, endFrame: (i + 1) * 2, rms: v, nativeRms: v, dbfs: null, lowRms: 0});
  const env = [0, 0, 1, 1, 1, 0.7, 0.45, 0.2, 0.05, 0, 0].map(point);
  assert.deepEqual(songEdges(env, 22, 8), {leadInSilenceSeconds: 0.5, fadeOutStartSeconds: 1, tailSilenceSeconds: 0.5});
  assert.equal(songEdges(env.slice(0, 6), 22, 8).tailSilenceSeconds, null);
  assert.equal(songEdges(env.slice(2), 22, 8).leadInSilenceSeconds, null);
  assert.equal(songEdges([...env.slice(0, 7), ...env.slice(8)], 22, 8).fadeOutStartSeconds, null);
  assert.deepEqual(phaseEvidence([0, 1, 2, 3, 4, 5, 6, 7], [3, 0, 2, 1].map(phase => ({phase, value: phase === 2 ? 3 : 1}))),
    {anchorFrame: 0, support: [1/6, 1/6, 0.5, 1/6]});
  assert.deepEqual(drumlessBars([{lufs: -20, lowShare: 0.4, attacks: 0, kickOnsets: 0}]), [null]);
});

test('synthetic 4/4 break has section boundaries and drumless bars within one bar', () => {
  const rate = 16000, options = {sampleRate: rate, bpm: 120, bars: 28};
  const drums = makeMixFixture({...options, chords: false}).channels[0]!;
  const pcm = Float32Array.from(drums, (x, i) => {
    const t = i / rate, inBreak = t >= 16 && t < 32;
    return (inBreak ? 0 : x * 1.5) + 0.015 * Math.sin(2 * Math.PI * 440 * t);
  });
  const audio = {sampleRate: rate, channels: [pcm]};
  const a = analyzeMixAudio(audio, {generationBpm: 120, requestedDownbeatFrame: 0}, audio);
  const sections = labelSongStructure(a);
  assert.ok(sections);
  const d = buildSongDossier({...a, songStructure: sections}, context);
  const ext = d.analysisExtensions!;
  for (const time of [16, 32]) assert.ok(d.sections.some(s => Math.abs(s.startSeconds - time) <= 2), JSON.stringify(d.sections));
  const detected = ext.bars.filter(b => b.drumless === true);
  assert.ok(detected.length >= 7, JSON.stringify(ext.bars));
  assert.ok(Math.abs(detected[0]!.startSeconds - 16) <= 2);
  assert.ok(Math.abs(detected.at(-1)!.endSeconds - 32) <= 2);
  assert.ok(ext.bars.filter(b => b.startSeconds > 34).every(b => b.drumless === false));
  assert.ok(ext.barPhase && ext.barPhase.support.length === 4);
  assert.deepEqual(parseSongDossier(JSON.parse(JSON.stringify(d))), d);
  const {analysisExtensions: _extension, ...old} = d;
  const archived = {...old, key: {...old.key, analysis: 'song-dossier@1+mix-analysis-v5+mix-structure@1'}};
  assert.deepEqual(parseSongDossier(archived), archived);
  assert.equal(isCurrentFor(archived, context.identity), false);
  assert.throws(() => parseSongDossier({...d, analysisExtensions: {...ext, bars: [{...ext.bars[0], lowShare: 2}]}}), /Invalid song dossier/);
  assert.throws(() => parseSongDossier({...d, analysisExtensions: {...ext, bars: [ext.bars[0], ext.bars[0]]}}), /Invalid song dossier/);
});

test('short native-channel budget, partial edges and capped bars never fill unobserved positions', () => {
  const audio = makeMixFixture({sampleRate: 8000, bars: 8, stereo: 'same'});
  const mono = {sampleRate: audio.sampleRate, channels: [audio.channels[0]!]};
  const measuredFrames = 5 * audio.sampleRate;
  const shorter = {sampleRate: audio.sampleRate, channels: audio.channels.map(c => c.subarray(0, measuredFrames))};
  const a = analyzeMixAudio(mono, {generationBpm: 120, requestedDownbeatFrame: 0}, shorter);
  const d = buildSongDossier(a, {...context, channels: 2});
  assert.ok(d.analysisExtensions!.bars.length > 0);
  assert.ok(d.analysisExtensions!.bars.every(b => b.endSeconds <= 5));
  assert.equal(d.analysisExtensions!.edges.tailSilenceSeconds, null);
  assert.equal(d.analysisExtensions!.edges.fadeOutStartSeconds, null);
  const bounded = sampleAnalysis();
  const base = bounded.tempo.candidates[0]!;
  const candidates = [{...base, bpm: 60, strength: 1, gridCoverage: 0.75},
    {...base, bpm: 180, strength: 0.8, gridCoverage: 0.5}, {...base, bpm: 137, strength: 0.2, gridCoverage: 0.6}];
  const rivals = buildSongDossier({...bounded, tempo: {...bounded.tempo, bpm: 120, candidates}}, context);
  assert.deepEqual(parseSongDossier(JSON.parse(JSON.stringify(rivals))).analysisExtensions!.tempoAlternatives,
    [{bpm: 60, ratio: '2:1', support: 0.75}, {bpm: 180, ratio: '2:3', support: 0.5}]);
  const template = {...bar(0, 1), measurement: {lufs: -3120, lowShare: 0.123456, kickOnsets: 3, attacks: 5}};
  const cueFeatures = Array.from({length: 600}, (_, i) => ({...template, frame: i * 1600, endFrame: (i + 1) * 1600}));
  const large = buildSongDossier({...bounded, cueFeatures}, context);
  assert.equal(large.analysisExtensions!.measuredBars, 600);
  assert.equal(large.analysisExtensions!.bars.length, SONG_DOSSIER_LIMITS.bars);
  assert.ok(Buffer.byteLength(JSON.stringify(large)) < SONG_DOSSIER_LIMITS.maxBytes);
});
