/** Node adapters for the production song analysis, set planner, transform and pre-check.
 * Only PCM buffers are allocated. There is no audio device, playback clock or server. */
import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {readPcm16Wav} from '../src/audio.js';
import {packReader} from '../src/node.js';
import {validatePackManifest} from '../src/pack.js';
import {analyzeMixAudio, measureMixLevel, nativeSamplePeak} from '../src/mix-analysis.js';
import {isBeatmatchedRecipe, MIX_OVERLAP_BEATS, type MixRecipe} from '../src/mix-planner.js';
import {chooseSetTransition, gridAlignedAnalysis, layeredRecipeKey, MixAnalysisCache, prepareOutgoingLoop,
  renderPlannedMix, renderSetBlend, setTransitionRecord, type MixPreparationRuntime} from '../src/mix-transition.js';
import {renderFiniteLoop, renderTimePitch} from '../src/time-pitch.js';
import type {DecodedRecording} from '../src/web-audio.js';
import {replayOverrides, type TransitionPlanRecord} from '../web/transition-policy.js';
import type {PrecheckRequest} from '../web/mix-precheck-data.js';
import type {ReplayEntry} from './transitions-replay-journal.js';

function memoryBuffer(channels: number, frames: number, rate: number): AudioBuffer {
  const samples = Array.from({length: channels}, () => new Float32Array(frames));
  return {sampleRate: rate, length: frames, duration: frames / rate, numberOfChannels: channels,
    getChannelData: c => samples[c]!,
    copyToChannel: (data, c, start = 0) => samples[c]!.set(data, start),
    copyFromChannel: (dest, c, start = 0) => dest.set(samples[c]!.subarray(start, start + dest.length))};
}
const runtime: MixPreparationRuntime = {
  analyze: async (a, b, _signal, opts) => ({from: analyzeMixAudio(a, opts?.from), to: analyzeMixAudio(b, opts?.to)}),
  analyzeOne: async (pcm, _signal, options, level) => ({...analyzeMixAudio(pcm, options, level ?? pcm), level: measureMixLevel(level ?? pcm)}),
  scanPeak: async pcm => nativeSamplePeak(pcm),
  render: async (pcm, options) => renderTimePitch(pcm, options),
  renderLoop: async (pcm, frames, tail, bars, gain) => renderFiniteLoop(pcm, frames, tail, bars, gain),
};
export type SongLookup = (ref: TransitionPlanRecord['from'] | TransitionPlanRecord['to']) => Promise<DecodedRecording>;

export async function openReplayPack(directory: string): Promise<SongLookup> {
  return replayPack(await packReader(directory));
}
export async function replayPack(read: (name: string) => Promise<Uint8Array>): Promise<SongLookup> {
  const manifest = await read('manifest.json');
  if (manifest.byteLength > 1024 * 1024) throw new Error('Pack manifest exceeds 1 MiB.');
  const pack = validatePackManifest(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(manifest)));
  const recent = new Map<string, DecodedRecording>();
  return async ref => {
    const asset = pack.assets.find(a => a.id === ref.id && a.file.sha256 === ref.sha256 && a.source_kind === 'recording');
    if (!asset) throw new Error('Song missing from pack or SHA-256 changed: ' + ref.id);
    const held = recent.get(asset.id);
    if (held) return held;
    const bytes = await read(asset.file.path);
    if (bytes.length !== asset.file.bytes || createHash('sha256').update(bytes).digest('hex') !== ref.sha256) throw new Error('Song bytes differ from the recorded SHA-256: ' + ref.id);
    const wav = readPcm16Wav(bytes);
    if (wav.sample_rate !== asset.file.sample_rate || wav.frames !== asset.file.frames || wav.channels !== asset.file.channels) throw new Error('Song dimensions differ from the pack manifest: ' + ref.id);
    const data = new DataView(bytes.buffer, bytes.byteOffset + wav.data_offset, wav.data_bytes);
    const buffer = memoryBuffer(wav.channels, wav.frames, wav.sample_rate);
    for (let c = 0; c < wav.channels; c++) {
      const channel = buffer.getChannelData(c);
      for (let i = 0; i < wav.frames; i++) channel[i] = data.getInt16((i * wav.channels + c) * 2, true) / 32768;
    }
    const song = {asset, buffer};
    if (recent.size >= 2) recent.delete(recent.keys().next().value!);
    recent.set(asset.id, song);
    return song;
  };
}

export function selectedPlanReplay(lookup: SongLookup) {
  const cache = new MixAnalysisCache();
  return async (entry: ReplayEntry): Promise<PrecheckRequest> => {
    const record = entry.plan, overrides = replayOverrides(record);
    const from = await lookup(record.from), to = await lookup(record.to), rate = record.sampleRate;
    if (from.buffer.sampleRate !== rate || to.buffer.sampleRate !== rate) throw new Error('Native WAV and recorded playback sample rates differ; browser resampling is unavailable.');
    const a = entry.fromWindow === null ? await cache.analyzeSong(from, runtime) : await cache.analyze(from, runtime, undefined, entry.fromWindow);
    const b = await cache.analyzeSong(to, runtime);
    if (!a.ok || !b.ok) throw new Error(!a.ok ? a.reason : !b.ok ? b.reason : 'Missing song analysis.');
    const recipe = record.recipe === 'fallback-layered-entry' && record.entryStyle ? layeredRecipeKey(record.entryStyle.style) : overrides.recipe;
    const overlap = MIX_OVERLAP_BEATS.find(n => n === (record.overlapBars ?? 0) * 4);
    const maxStretch = record.settings?.snapshot.maxStretch;
    const ownerRecipe = recipe === 'fallback-cut' ? 'cut'
      : record.mode === 'manual' && !recipe.startsWith('fallback-') ? recipe as MixRecipe : undefined;
    const choice = chooseSetTransition({
      from: {asset: from.asset, analysis: a.analysis, frames: from.buffer.length},
      to: {asset: to.asset, analysis: b.analysis, frames: to.buffer.length, channels: to.buffer.numberOfChannels},
      sampleRate: rate, earliestFrame: 0, boundary: {bars: 1, anchorBar: 0},
      candidate: {recipe, replayExitFrame: overrides.fromExitFrame, exitBar: record.from.exitBar - 1, entryFrame: overrides.toEntryFrame,
        bars: record.overlapBars, lastRung: record.entryStyle?.lastRung === true},
      options: {toEntryFrame: overrides.toEntryFrame, fromLevelGain: entry.fromGain,
        ...(overrides.choreography ? {choreography: overrides.choreography} : {}),
        ...(overrides.meetBpm !== null ? {meetBpm: overrides.meetBpm} : {}),
        ...(overlap ? {overlapBeats: overlap} : {}), ...(ownerRecipe ? {recipe: ownerRecipe} : {})},
      ...(maxStretch?.mode === 'manual' && typeof maxStretch.value === 'number' ? {settings: {maxStretch: maxStretch.value / 100}} : {}),
    });
    if (choice.kind === 'unavailable') throw new Error('Current planner refused the recorded choice: ' + choice.reason);
    const rebuilt = setTransitionRecord(choice, record.from, {...record.to, frames: to.buffer.length}, rate, record.mode, record.seed);
    if (rebuilt.recipe !== record.recipe || rebuilt.from.exitFrame !== overrides.fromExitFrame || rebuilt.to.entryFrame !== overrides.toEntryFrame ||
      rebuilt.overlapBars !== record.overlapBars || rebuilt.tempo.meetBpm !== overrides.meetBpm ||
      !isDeepStrictEqual(rebuilt.choreography, overrides.choreography) ||
      (record.entryStyle && rebuilt.entryStyle?.style !== record.entryStyle.style)) {
      throw new Error('Current planner cannot reconstruct the recorded recipe, cue frames, overlap, choreography or meeting tempo.');
    }
    // These production renderers use only sampleRate and createBuffer on their context.
    const context = {sampleRate: rate, createBuffer: memoryBuffer} as BaseAudioContext;
    const analysis = {from: a.analysis, to: b.analysis};
    let plan = choice.plan, incoming = to, entryFrame = plan.toEntryFrame;
    if (choice.kind === 'analyzed' && (choice.plan.recipe === 'tempo-ramp' || choice.plan.recipe === 'brake')) {
      ({plan, incoming, entryFrame} = await renderPlannedMix(context, from, to, choice.plan, analysis, undefined, runtime));
    } else if (choice.kind === 'analyzed' && isBeatmatchedRecipe(choice.plan.recipe)) {
      ({plan, incoming, entryFrame} = await renderSetBlend(context, to, choice.plan, analysis.to, undefined, runtime));
    }
    const loopBuffer = plan.kind === 'mix' ? await prepareOutgoingLoop(context, from, plan, entry.fromGain, undefined, runtime) : undefined;
    return {plan, from, to, incoming, entryFrame, fromGain: entry.fromGain, ...(loopBuffer ? {loopBuffer} : {}),
      analysis: {from: gridAlignedAnalysis(analysis.from, choice.fromGrid), to: gridAlignedAnalysis(analysis.to, choice.toGrid)}};
  };
}
