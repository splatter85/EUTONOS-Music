/**
 * Transition engine increment 8 (engine-audition@1, engine-hooks@1): the audition panel's engine and the read-only S24
 * hooks. Original synthetic songs (never owner audio) run through the real analysis, generator, model, planner, render,
 * pre-check (inline) and evaluator renderer. The preview isolation test uses the call-recording audio double, so it
 * proves graph wiring only. Engineering evidence only: nothing here is listened to.
 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test, {after, before} from 'node:test';
import {decodeRecording, loadBrowserPack, type LoadedBrowserPack} from '../src/browser-pack.js';
import {analyzeMixAudio, measureMixLevel, nativeSamplePeak} from '../src/mix-analysis.js';
import {MixAnalysisCache, type MixPreparationRuntime} from '../src/mix-transition.js';
import {SmallPlayer} from '../src/player.js';
import {renderFiniteLoop, renderTimePitch} from '../src/time-pitch.js';
import {AUDITION_LIMITS, AUDITION_WHY, AuditionPreview, auditionCandidate, auditionHookInput, ENGINE_AUDITION_VERSION, listAuditionCandidates,
  makeAuditionPair, renderAuditionClip, type AuditionCandidate, type AuditionPair, type AuditionResult, type AuditionSong} from '../web/engine-audition.js';
import {ENGINE_HOOKS_VERSION, engineOpportunities, opportunitiesFromTable, scorePair} from '../web/engine-hooks.js';
import {buildPriorSnapshot, defaultPriorSnapshot, descriptorOfCandidate, meanTerm} from '../web/engine-learning.js';
import {buildTable} from '../web/engine-search.js';
import {defaultDjSettings, settingsStamp} from '../web/dj-settings.js';
import {inlineMixPrecheck} from '../web/mix-precheck-inline.js';
import {makeTransitionFeedback} from '../web/transition-feedback.js';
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

let set: Awaited<ReturnType<typeof buildSyntheticSet>>;
let loaded: LoadedBrowserPack;
let songs: AuditionSong[];
let pair: AuditionPair;
let renderContext: SetContext;
let playable: {candidate: AuditionCandidate; result: AuditionResult} | null = null;
const cache = new MixAnalysisCache();

async function song(context: BaseAudioContext, id: string): Promise<AuditionSong> {
  const asset = loaded.pack.assets.find(a => a.id === set.idFor(id))!;
  const recording = await decodeRecording(loaded, context, asset);
  const analysis = await cache.analyzeSong(recording, runtime);
  assert.ok(analysis.ok, 'synthetic song analysed');
  return {asset, recording, analysis: analysis.analysis};
}
before(async () => {
  set = await buildSyntheticSet([{id: 'au-a', bpm: 120, bars: 64, tonic: 9}, {id: 'au-b', bpm: 120, bars: 64, tonic: 4}]);
  const fetcher = (async (input: string | URL | Request) => new Response(new Uint8Array(await readFile(
    join(set.out, ...decodeURIComponent(new URL(String(input)).pathname).slice(1).split('/')))))) as typeof fetch;
  loaded = await loadBrowserPack(new URL('http://localhost/pack/manifest.json'), false, fetcher, {allowUnreviewed: true, set: true});
  renderContext = new SetContext();
  songs = [await song(renderContext.audio, 'au-a'), await song(renderContext.audio, 'au-b')];
  pair = makeAuditionPair(songs[0]!, songs[1]!);
});
after(async () => { await set?.cleanup(); });

async function firstPlayable(): Promise<{candidate: AuditionCandidate; result: AuditionResult}> {
  if (playable) return playable;
  const list = listAuditionCandidates(pair);
  const stamp = settingsStamp(defaultDjSettings());
  for (const candidate of list.candidates) {
    const result = await auditionCandidate(pair, candidate, {context: renderContext.audio, runtime, precheck: inlineMixPrecheck, settingsStamp: stamp});
    if (result.status === 'pass' || result.status === 'warn') return (playable = {candidate, result});
  }
  throw new Error('No listed candidate passed the pre-check: ' + list.candidates.map(c => c.recipe).join(', '));
}

test('candidate listing: ranked, one per recipe, never a cut, annotated with label, learning and claims', () => {
  const list = listAuditionCandidates(pair);
  assert.equal(list.version, ENGINE_AUDITION_VERSION);
  assert.ok(list.candidates.length > 0 && list.candidates.length <= AUDITION_LIMITS.maxListed);
  assert.deepEqual(list.candidates.map(c => c.rank), list.candidates.map((_, i) => i + 1));
  assert.equal(new Set(list.candidates.map(c => c.recipe)).size, list.candidates.length, 'one per recipe');
  for (let i = 1; i < list.candidates.length; i++) assert.ok(list.candidates[i - 1]!.model.score >= list.candidates[i]!.model.score, 'best first');
  for (const c of list.candidates) {
    assert.notEqual(c.kind, 'cut');
    assert.ok(c.label.length > 0);
    assert.ok(c.claims.judgedAs.length > 0 && typeof c.claims.beatLocked === 'boolean');
    assert.equal(c.learning.term, 0, 'no ratings: no learned term');
    assert.equal(c.learning.priorHash, defaultPriorSnapshot().hash);
    assert.ok(c.exitSeconds >= pair.earliestFrame / pair.sampleRate - 1e-3, 'exits from the audition floor onward');
    assert.ok(c.notes.some(n => n.startsWith('claims: ')));
  }
  assert.equal(list.pair.fromId, songs[0]!.asset.id);
  const narrowed = listAuditionCandidates(pair, {limit: 2});
  assert.deepEqual(narrowed.candidates.map(c => c.id), list.candidates.slice(0, 2).map(c => c.id));
});

test('determinism: the same pair gives the same list, plan record and clip', async () => {
  const again = makeAuditionPair(songs[0]!, songs[1]!);
  assert.deepEqual(listAuditionCandidates(again), listAuditionCandidates(pair));
  const {candidate, result} = await firstPlayable();
  const second = await auditionCandidate(again, candidate, {context: renderContext.audio, runtime, precheck: inlineMixPrecheck,
    settingsStamp: settingsStamp(defaultDjSettings())});
  assert.equal(second.status, result.status);
  assert.equal(second.record!.id, result.record!.id, 'same plan record id');
  const a = renderAuditionClip(result), b = renderAuditionClip(second);
  assert.deepEqual(a.marks, b.marks);
  assert.equal(a.channels.length, b.channels.length);
  a.channels.forEach((data, c) => assert.deepEqual(data, b.channels[c]));
});

test('a checked candidate gives an evaluator-rendered clip; FAIL, unavailable and refused results are never played', async () => {
  const {result} = await firstPlayable();
  const clip = renderAuditionClip(result);
  assert.equal(clip.sampleRate, pair.sampleRate);
  assert.ok(clip.channels[0]!.length > 0);
  assert.ok(clip.marks.S <= clip.marks.T && clip.marks.T <= clip.marks.E);
  assert.ok(clip.peak > 0 && clip.peak <= AUDITION_LIMITS.maxClipSample);
  for (const status of ['fail', 'unavailable', 'refused'] as const)
    assert.throws(() => renderAuditionClip({...result, status}), /Only a candidate that passed/);
  const {request: _request, ...noRequest} = result;
  assert.throws(() => renderAuditionClip(noRequest), /Only a candidate that passed/);
});

test('preview isolation: the clip plays in its own context and never connects to the live master or stream tap', async () => {
  const live = new SetContext();
  const player = new SmallPlayer(live.audio, loaded, null, runtime, undefined, inlineMixPrecheck);
  await player.playAsset(set.idFor('au-a'));
  live.advance(0.5);
  player.createStreamTap();
  const liveNodes = (): NodeDouble[] => [live.destination as unknown as NodeDouble, ...live.gains, ...live.sources, ...live.streamTaps, ...live.delays];
  const before = {nodes: liveNodes().length, connections: liveNodes().map(n => [...n.connections]), starts: live.sources.map(s => s.starts.length),
    queue: JSON.stringify(player.snapshot()), pairSearch: player.pairSearch};
  const {result} = await firstPlayable();
  const preview = new SetContext(), owner = new AuditionPreview(preview.audio);
  let ended = 0;
  owner.play(renderAuditionClip(result), 0.8, () => { ended++; });
  assert.equal(owner.playing, true);
  assert.equal(preview.sources.length, 1);
  const [source] = preview.sources, [gain] = preview.gains;
  assert.deepEqual(source!.connections, [gain]);
  assert.deepEqual(gain!.connections, [preview.destination]);
  assert.equal(source!.starts.length, 1);
  // Nothing new in the live graph: same nodes, same connections, no new starts; player state and pair search untouched.
  assert.equal(liveNodes().length, before.nodes);
  assert.deepEqual(liveNodes().map(n => [...n.connections]), before.connections);
  assert.deepEqual(live.sources.map(s => s.starts.length), before.starts);
  assert.equal(JSON.stringify(player.snapshot()), before.queue);
  assert.equal(player.pairSearch, 'off', 'pair search stays off by default');
  for (const node of [source!, gain!]) for (const target of node.connections) assert.ok(!liveNodes().includes(target as unknown as NodeDouble));
  owner.stop();
  assert.equal(owner.playing, false);
  assert.equal(ended, 1);
  assert.deepEqual(source!.connections, []);
  assert.deepEqual(gain!.connections, []);
  // The engine module never reaches the player: it imports neither the player nor the stream tap.
  const sourceText = await readFile(new URL('../../web/engine-audition.ts', import.meta.url), 'utf8');
  assert.ok(!/from '\.\.\/src\/player\.js'/.test(sourceText) && !/createStreamTap|createMediaStreamDestination/.test(sourceText));
  player.stop();
});

test('rating: the audition plan record carries the booth stamp and its rating feeds the learning snapshot', async () => {
  const {candidate, result} = await firstPlayable();
  const record = result.record!;
  validateTransitionPlanRecord(record);
  assert.equal(record.mode, 'manual');
  assert.equal(record.why?.[0], AUDITION_WHY);
  const stamp = settingsStamp(defaultDjSettings());
  assert.deepEqual(record.settings, stamp, 'booth stamp on the plan record');
  const feedback = makeTransitionFeedback({plan: record, rating: 'love', device: 'pc', at: '2026-11-25T00:00:00.000Z',
    measured: {status: result.status as 'pass' | 'warn', reason: result.reason, fallbackAfterFailedChecks: null}});
  assert.deepEqual(feedback.settings, stamp, 'rating stamped with the booth setting');
  const snapshot = buildPriorSnapshot({ratings: [feedback]});
  assert.equal(snapshot.source.ratings, 1, 'the audition rating is a learning input');
  const descriptor = descriptorOfCandidate({spec: candidate.spec}, listAuditionCandidates(pair).pair.band);
  assert.ok(meanTerm(snapshot, descriptor) > meanTerm(defaultPriorSnapshot(), descriptor), 'a love raises that family');
  const relisted = listAuditionCandidates(pair, {priors: snapshot}).candidates.find(c => c.recipe === candidate.recipe)!;
  assert.equal(relisted.learning.familyRatings, 1);
  assert.equal(relisted.learning.priorHash, snapshot.hash);
  const dislike = makeTransitionFeedback({plan: record, rating: 'dislike', device: 'pc', at: '2026-11-25T00:01:00.000Z', measured: null});
  assert.ok(meanTerm(buildPriorSnapshot({ratings: [feedback, dislike]}), descriptor) < meanTerm(snapshot, descriptor), 'the latest rating per plan counts');
});

test('S24 hooks: read-only, typed, deterministic, and agree with the audition list', () => {
  const input = auditionHookInput(pair);
  const o = engineOpportunities(input);
  assert.equal(o.version, ENGINE_HOOKS_VERSION);
  assert.equal(o.schedules, false);
  assert.equal(o.teaser.intent, 'not-wired');
  assert.equal(o.best?.id, listAuditionCandidates(pair).candidates[0]!.id, 'best = the top of the audition list');
  assert.equal(o.best?.status, 'modelled');
  assert.ok(o.candidates > 0);
  assert.equal(o.sections.from.length, pair.from.dossier.sections.length);
  assert.equal(o.sweeten.exitSeconds, o.best!.exitSeconds);
  for (const w of o.teaser.windows) assert.ok(w.endSeconds <= o.best!.exitSeconds);
  assert.deepEqual(engineOpportunities(auditionHookInput(makeAuditionPair(songs[0]!, songs[1]!))), o);
  assert.deepEqual(JSON.parse(JSON.stringify(o)), o, 'plain data only');
  const scored = scorePair(input);
  const table = buildTable({fromId: 'a', toId: 'b', fromSha256: 'x', toSha256: 'y', versions: {}}, [...scored.scored], scored.set.candidates.length);
  const frozen = JSON.stringify(table);
  const fromTable = opportunitiesFromTable(table, pair.from.dossier, pair.to.dossier, pair.sampleRate);
  assert.equal(fromTable.schedules, false);
  assert.equal(fromTable.best?.status, 'modelled');
  assert.equal(JSON.stringify(table), frozen, 'the table is not changed');
  const checked = table.slots[table.slots.length - 1]!.ranked[0]!;
  checked.status = 'checked-warn'; checked.final = 0.01;
  assert.equal(opportunitiesFromTable(table, pair.from.dossier, pair.to.dossier, pair.sampleRate).best?.id, checked.spec.id, 'a checked candidate outranks modelled ones');
});
