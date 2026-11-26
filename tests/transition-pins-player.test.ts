/**
 * EMF-S23 transition editor through the real player (original synthetic songs, real analysis/planner/render path, injected
 * pre-check): a pinned audition candidate is planned through the exact-candidate call and still pre-checked; a failing pin
 * falls back to the ladder with a visible note; no pin leaves the output bit-identical. Listening NOT TESTED.
 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test, {after, before} from 'node:test';
import {decodeRecording, loadBrowserPack, type LoadedBrowserPack} from '../src/browser-pack.js';
import {analyzeMixAudio, measureMixLevel, nativeSamplePeak} from '../src/mix-analysis.js';
import {downbeatAt, MixAnalysisCache, type MixPreparationRuntime} from '../src/mix-transition.js';
import {SmallPlayer} from '../src/player.js';
import {renderFiniteLoop, renderTimePitch} from '../src/time-pitch.js';
import {defaultDjSettings} from '../web/dj-settings.js';
import {listAuditionCandidates, makeAuditionPair, type AuditionSong} from '../web/engine-audition.js';
import {PRECHECK_PROTOCOL, type PrecheckReport, type PrecheckRuntime} from '../web/mix-precheck-data.js';
import {pinFromCandidate, type PinLookup, type TransitionPin} from '../web/transition-pins.js';
import {validateTransitionPlanRecord} from '../web/transition-policy.js';
import {ContextDouble, NodeDouble, ParameterDouble} from './audio-double.js';
import {buildSyntheticSet, decodePcm16} from './helpers/synthetic-set.js';

function audioBuffer(rate: number, channels: Float32Array[]): AudioBuffer {
  return {sampleRate: rate, length: channels[0]!.length, duration: channels[0]!.length / rate, numberOfChannels: channels.length,
    getChannelData: (i: number) => channels[i]!, copyToChannel: (source: Float32Array, i: number) => channels[i]!.set(source)} as AudioBuffer;
}
class FilterDouble extends NodeDouble {
  type: BiquadFilterType = 'lowpass';
  readonly frequency = new ParameterDouble(); readonly gain = new ParameterDouble(); readonly Q = new ParameterDouble();
}
class SetContext extends ContextDouble {
  constructor() { super(16000); }
  createBiquadFilter(): BiquadFilterNode { return new FilterDouble(this.audio) as unknown as BiquadFilterNode; }
  createBuffer(count: number, frames: number, rate: number): AudioBuffer { return audioBuffer(rate, Array.from({length: count}, () => new Float32Array(frames))); }
  override async decodeAudioData(input: ArrayBuffer): Promise<AudioBuffer> { const pcm = decodePcm16(new Uint8Array(input)); return audioBuffer(this.sampleRate, pcm.channels); }
}
const runtime: MixPreparationRuntime = {
  analyze: async (from, to) => ({from: analyzeMixAudio(from), to: analyzeMixAudio(to)}),
  render: async (audio, options) => renderTimePitch(audio, options),
  scanPeak: async audio => nativeSamplePeak(audio),
  renderLoop: async (audio, loop, tail, bars, gain) => renderFiniteLoop(audio, loop, tail, bars, gain),
  analyzeOne: async (audio, _signal, options, levelAudio) => ({...analyzeMixAudio(audio, options), level: measureMixLevel(levelAudio ?? audio)}),
};
interface Calls { frames: number[] }
const counting = (calls: Calls, status: 'pass' | 'fail' = 'pass'): PrecheckRuntime => async request => {
  calls.frames.push(request.plan.fromExitFrame);
  return {version: PRECHECK_PROTOCOL, status, reason: `synthetic ${status}`, evaluation: null, coverage: null} as PrecheckReport;
};

let set: Awaited<ReturnType<typeof buildSyntheticSet>>;
let loaded: LoadedBrowserPack;
let pinnable: {pin: TransitionPin; exitFrame: number; fromSha: string; toSha: string};
const fetcher = (async (input: string | URL | Request) => new Response(new Uint8Array(await readFile(
  join(set.out, ...decodeURIComponent(new URL(String(input)).pathname).slice(1).split('/')))))) as typeof fetch;

before(async () => {
  set = await buildSyntheticSet([{id: 'pin-a', bpm: 120, bars: 96, tonic: 9}, {id: 'pin-b', bpm: 120, bars: 96, tonic: 4}]);
  loaded = await loadBrowserPack(new URL('http://localhost/pack/manifest.json'), false, fetcher, {allowUnreviewed: true, set: true});
  // Offline audition at the player's rate, exactly as the Studio panel builds it.
  const context = new SetContext(), cache = new MixAnalysisCache();
  const song = async (id: string): Promise<AuditionSong> => {
    const asset = loaded.pack.assets.find(a => a.id === set.idFor(id))!;
    const recording = await decodeRecording(loaded, context.audio, asset);
    const analysis = await cache.analyzeSong(recording, runtime);
    assert.ok(analysis.ok);
    return {asset, recording, analysis: analysis.analysis};
  };
  const pair = makeAuditionPair(await song('pin-a'), await song('pin-b'));
  const list = listAuditionCandidates(pair);
  // Prefer a candidate that differs from the engine's own first choice so the pin visibly matters.
  const candidate = list.candidates.filter(c => c.kind !== 'cut').at(-1)!;
  assert.ok(candidate, 'the audition lists a pinnable candidate');
  const pin = pinFromCandidate(candidate.spec, pair.sampleRate, new Date(Date.UTC(2026, 10, 25, 10, 0, 0)));
  pinnable = {pin, exitFrame: downbeatAt(pair.from.grid, pin.candidate.exitBar), fromSha: pair.from.asset.file.sha256, toSha: pair.to.asset.file.sha256};
});
after(async () => { await set?.cleanup(); });

async function handover(lookup: PinLookup | null | 'unset', precheck: PrecheckRuntime) {
  const context = new SetContext();
  const player = new SmallPlayer(context.audio, loaded, null, runtime, undefined, precheck);
  try {
    player.setDjSettings(defaultDjSettings());
    if (lookup !== 'unset') player.setTransitionPins(lookup);
    const ids = ['pin-a', 'pin-b'].map(id => set.idFor(id));
    await player.playAsset(ids[0]!); context.advance(0.5);
    await player.scheduleMixTo(ids[1]!, {bars: 4, anchor: 'song'});
    const snap = player.snapshot();
    return {record: validateTransitionPlanRecord(snap.mix!.summary!.set!.transition!), reason: snap.mix!.reason ?? '', summary: snap.mix!.summary!};
  } finally { await player.dispose(); }
}

test('player: the pinned candidate is planned through the exact-candidate call, pre-checked, and said in plain words', async () => {
  const calls: Calls = {frames: []};
  const lookup: PinLookup = (from, to) => from === pinnable.fromSha && to === pinnable.toSha ? pinnable.pin : null;
  const {record, reason} = await handover(lookup, counting(calls));
  assert.ok(calls.frames.length >= 1, 'the evaluator pre-check ran');
  assert.equal(calls.frames[0], pinnable.exitFrame, 'the first pre-checked plan exits at the pinned bar');
  assert.equal(record.from.exitFrame, pinnable.exitFrame, 'the scheduled plan is the pinned one');
  assert.equal(record.mode, 'manual'); assert.equal(record.seed, null);
  assert.ok(record.why.some(w => w.startsWith('Pinned by the owner (transition-pins@1): ' + pinnable.pin.key)), record.why.join(' | '));
  assert.ok(record.why.some(w => /listening NOT TESTED/.test(w)));
  assert.match(reason, /^Pinned handover \(transition-pins@1\)\. /);
  assert.equal(record.learning, undefined, 'a pinned handover carries no learning record');
  assert.notEqual(record.recipe, 'fallback-cut');
});

test('player: a pin that fails its pre-check falls back to the ladder with a visible note (never a cut)', async () => {
  const calls: Calls = {frames: []};
  let n = 0;
  // Fail only the first pre-check (the pin's); the ladder's own checks pass.
  const precheck: PrecheckRuntime = async request => (++n === 1 ? counting(calls, 'fail') : counting(calls))(request);
  const lookup: PinLookup = () => pinnable.pin;
  const {record, reason} = await handover(lookup, precheck);
  assert.equal(calls.frames[0], pinnable.exitFrame, 'the pin was tried first');
  assert.ok(record.why.some(w => w.startsWith(`The pinned handover ${pinnable.pin.key} could not be used (pre-check FAIL`)), record.why.join(' | '));
  assert.ok(record.why.some(w => /the ladder chose this one instead/.test(w)));
  assert.match(reason, /^Pinned handover unusable; the ladder chose\. /);
  assert.notEqual(record.mode, 'manual');
  assert.notEqual(record.recipe, 'fallback-cut'); assert.notEqual(record.recipe, 'cut');
  assert.ok(record.rejected.some(r => r.recipe.startsWith('pinned ')), 'the failed pin is listed as rejected');
});

test('player: a pin at another sample rate, or with an exit far beyond the song, is refused with a note', async () => {
  const otherRate: TransitionPin = {...pinnable.pin, sampleRate: 48000};
  const a = await handover(() => otherRate, counting({frames: []}));
  assert.ok(a.record.why.some(w => /could not be used \(it was pinned at 48000 Hz/.test(w)), a.record.why.join(' | '));
  const beyond: TransitionPin = {...pinnable.pin, candidate: {...pinnable.pin.candidate, exitBar: 5000}};
  const b = await handover(() => beyond, counting({frames: []}));
  assert.ok(b.record.why.some(w => w.startsWith(`The pinned handover ${beyond.key} could not be used`)), b.record.why.join(' | '));
  assert.notEqual(b.record.recipe, 'fallback-cut');
});

test('player: no pin (unset, null lookup, or a lookup returning null) gives a bit-identical plan record', async () => {
  const base = await handover('unset', counting({frames: []}));
  const nullLookup = await handover(null, counting({frames: []}));
  const empty = await handover(() => null, counting({frames: []}));
  for (const other of [nullLookup, empty]) {
    assert.equal(other.record.id, base.record.id);
    assert.deepEqual(other.record, base.record);
    assert.equal(other.reason, base.reason);
  }
  assert.ok(!base.record.why.some(w => /Pinned|pinned/.test(w)));
});
