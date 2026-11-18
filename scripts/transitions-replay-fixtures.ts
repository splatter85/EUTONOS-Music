/** Synthetic regression pack. Integer oscillators keep PCM hashes independent of the platform's libm. */
import {createHash} from 'node:crypto';
import type {AudioAsset, AudioPack} from '../src/pack-types.js';
import type {GeneratedFixtures} from './generate-fixtures.js';

const RATE = 16000;
const BARS = 16;
const LEAD_IN = RATE / 2;
const songs = [
  {id: 'replay-90', bpm: 90, bass: 110, lead: 440, key: 'A minor', pcs: [0, 4, 9], trap: true, hot: false},
  {id: 'replay-118', bpm: 118, bass: 110, lead: 440, key: 'A minor', pcs: [0, 4, 9], trap: false, hot: false},
  {id: 'replay-120', bpm: 120, bass: 131, lead: 523, key: 'C major', pcs: [0, 4, 7], trap: false, hot: false},
  {id: 'replay-128', bpm: 128, bass: 185, lead: 740, key: 'F# major', pcs: [1, 6, 10], trap: false, hot: true},
] as const;
function triangle(frame: number, hz: number): number {
  const phase = frame * hz % RATE;
  return Math.round((4 * Math.abs(phase - RATE / 2) - RATE) * 4096 / RATE);
}
function makeSong(song: typeof songs[number]): {bytes: Buffer; frames: number} {
  const frames = LEAD_IN + Math.ceil(BARS * 240 * RATE / song.bpm);
  const bytes = Buffer.alloc(44 + frames * 2);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(RATE, 24); bytes.writeUInt32LE(RATE * 2, 28); bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(frames * 2, 40);
  for (let i = LEAD_IN; i < frames; i++) {
    const f = i - LEAD_IN, beat = f * song.bpm / (60 * RATE), bar = Math.floor(beat / 4);
    const phase = Math.floor(f - Math.floor(beat) * 60 * RATE / song.bpm);
    const drum = bar >= 10 && bar < 12 ? 0 : Math.trunc(triangle(f, 70) * Math.max(0, 1000 - phase) / 500);
    const bass = triangle(f, song.bass);
    const third = song.key === 'A minor' ? 6 / 5 : 5 / 4;
    const ratio = [1, third, 3 / 2, 2][Math.floor(beat) % 4]!;
    const lead = bar >= 4 && bar < 14 ? triangle(f, Math.round(song.lead * ratio)) : 0;
    // A secondary 3:2 pulse under a 90 BPM requested grid challenges the autocorrelation.
    const trap = song.trap && (f * song.bpm * 3) % (120 * RATE) < song.bpm * 3 * 120 ? 2800 : 0;
    const fade = bar < 4 ? 0.6 : bar >= 14 ? (BARS * 4 - beat) / 8 : 1;
    const sample = Math.round((drum + bass + lead + trap) * fade);
    // Near-full-scale hot master transient, below the signed PCM16 ceiling.
    const hot = song.hot && phase < 40 && bar >= 4 && bar < 10;
    bytes.writeInt16LE(hot ? 32500 : sample, 44 + 2 * i);
  }
  return {bytes, frames};
}
export function generateReplayFixtures(): GeneratedFixtures {
  const files = new Map<string, Buffer>();
  const evidence = 'PROVENANCE.md';
  files.set(evidence, Buffer.from('Original deterministic synthetic triangle tones and pulses. CC0-1.0. No external audio.\n'));
  const assets: AudioAsset[] = songs.map(song => {
    const {bytes, frames} = makeSong(song), path = 'audio/' + song.id + '.wav';
    files.set(path, bytes);
    return {id: song.id, revision: 1, title: song.id, source_kind: 'recording', eligibility: 'fixture-only',
      file: {path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, format: 'pcm16-wav',
        sample_rate: RATE, channels: 1, frames},
      rights: {origin: 'Original synthesized regression fixture', creator: 'EUTONOS Music', license: 'CC0-1.0',
        allowed_uses: ['playback','redistribution','sample-reuse'], evidence},
      genres: ['synthetic-test'], states: ['explore'], key: song.key, harmony_pitch_classes: song.pcs,
      timing: {bpm: song.bpm, meter: [4,4], bars: BARS, phrase_bars: 4, first_downbeat_frame: LEAD_IN}, cues: []};
  });
  const manifest: AudioPack = {schema_version: 'em.audio-pack.v0', id: 'transition-replay', revision: 1, assets,
    palettes: [], recipes: [], routes: []};
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
  return {manifest, files};
}
