/**
 * Engine increment 6 (learning) through the real player (original synthetic songs, real analysis/planner/render path,
 * injected pre-check): the plan record carries the selection kind, seed, chance and prior snapshot, and the explore cap
 * holds across consecutive handovers. Engineering evidence only (listening NOT TESTED).
 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test, {after, before} from 'node:test';
import {loadBrowserPack} from '../src/browser-pack.js';
import {analyzeMixAudio, measureMixLevel, nativeSamplePeak} from '../src/mix-analysis.js';
import type {MixPreparationRuntime} from '../src/mix-transition.js';
import {SmallPlayer} from '../src/player.js';
import {renderFiniteLoop, renderTimePitch} from '../src/time-pitch.js';
import {defaultDjSettings, mergeDjSettings} from '../web/dj-settings.js';
import {buildPriorSnapshot} from '../web/engine-learning.js';
import {PRECHECK_PROTOCOL, type PrecheckReport, type PrecheckRuntime} from '../web/mix-precheck-data.js';
import {makeTransitionFeedback} from '../web/transition-feedback.js';
import {makeTransitionPlanRecord, validateTransitionPlanRecord} from '../web/transition-policy.js';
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
const pass: PrecheckRuntime = async () => ({version: PRECHECK_PROTOCOL, status: 'pass', reason: 'synthetic pass', evaluation: null, coverage: null} as PrecheckReport);

let set: Awaited<ReturnType<typeof buildSyntheticSet>>;
before(async () => { set = await buildSyntheticSet([{id: 'lp-a', bpm: 120, bars: 96, tonic: 9}, {id: 'lp-b', bpm: 120, bars: 96, tonic: 4}]); });
after(async () => { await set?.cleanup(); });

async function setup() {
  const fetcher = (async (input: string | URL | Request) => new Response(new Uint8Array(await readFile(
    join(set.out, ...decodeURIComponent(new URL(String(input)).pathname).slice(1).split('/')))))) as typeof fetch;
  const loaded = await loadBrowserPack(new URL('http://localhost/pack/manifest.json'), false, fetcher, {allowUnreviewed: true, set: true});
  const context = new SetContext();
  const player = new SmallPlayer(context.audio, loaded, null, runtime, undefined, pass);
  const ids = ['lp-a', 'lp-b'].map(id => set.idFor(id));
  await player.playAsset(ids[0]!); context.advance(0.5);
  return {player, ids, context};
}

const versions = {policy: 'transition-policy@1', planner: 'p', analysis: 'a', choreography: 'eq-choreography@1', safety: 'transition-safety@1'} as const;
function dislikedCrossfades(n: number) {
  return Array.from({length: n}, (_, i) => makeTransitionFeedback({plan: makeTransitionPlanRecord({mode: 'explore', seed: i, versions,
    from: {id: 'x', sha256: 'aa', bpm: 120, exitFrame: 1, exitBar: 1}, to: {id: 'y', sha256: 'bb', bpm: 120, entryFrame: 0, entrySeconds: 0, skippedFraction: 0, entryRank: 0},
    sampleRate: 48000, tempo: {gap: 0, band: 'normal', meetBpm: null}, recipe: 'fallback-crossfade', choreography: null, overlapBars: 1, why: ['t'], rejected: []}),
  rating: 'dislike', device: 'pc', at: new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString()}));
}

test('player: learning records the selection kind, seed, chance and prior; the cap allows 1 explore draw in 4 handovers', async () => {
  const {player, ids, context} = await setup();
  try {
    player.setDjSettings(defaultDjSettings());
    player.setTransitionExplore(1234);
    const priors = buildPriorSnapshot({ratings: dislikedCrossfades(6)});
    player.setTransitionPriors(priors);
    assert.equal(player.transitionPriors.hash, priors.hash);
    const kinds: string[] = [];
    let target = 1;
    for (let k = 0; k < 4; k++) {
      await player.scheduleMixTo(ids[target]!, {bars: 4, anchor: 'song'});
      const snap = player.snapshot();
      const record = validateTransitionPlanRecord(snap.mix!.summary!.set!.transition!);
      const learning = record.learning;
      assert.ok(learning, 'a learning field once booth settings are applied');
      assert.equal(learning.prior.hash, priors.hash);
      assert.equal(learning.prior.ratings, 6);
      assert.equal(learning.mapping, 'rating-map@1');
      assert.ok(learning.chance > 0 && learning.chance <= 1, `chance ${learning.chance}`);
      assert.notEqual(record.recipe, 'cut'); assert.notEqual(record.recipe, 'fallback-cut');
      if (learning.selection !== 'auto') assert.equal(learning.seed, record.seed);
      if (learning.selection === 'learned') assert.ok(Math.abs(learning.term ?? 0) <= 0.2 + 1e-9);
      assert.ok(record.why.some(w => /Selection \(engine-learning@1\)/.test(w)));
      kinds.push(learning.selection);
      context.advance((snap.transitionEnd!.frame - player.clock.currentFrame) / 16000 + 0.01);
      player.snapshot();
      target = 1 - target;
    }
    assert.equal(kinds[0], 'explore', 'the first handover may explore');
    assert.ok(kinds.filter(k => k === 'explore').length <= 1, `at most one explore draw in four handovers: ${kinds}`);
    assert.ok(kinds.includes('learned'), `later handovers use the learned draw: ${kinds}`);
    assert.deepEqual(player.learningHistory, kinds);
    player.setTransitionPriors(null);
    assert.equal(player.transitionPriors.source.ratings, 0, 'null returns the defaults');
  } finally { await player.dispose(); }
});

test('player: learning off keeps every handover an explore draw; no settings means no learning field', async () => {
  const first = await setup();
  try {
    first.player.setTransitionExplore(77);
    await first.player.scheduleMixTo(first.ids[1]!, {bars: 4, anchor: 'song'});
    assert.equal(first.player.snapshot().mix!.summary!.set!.transition!.learning, undefined, 'older behaviour without booth settings');
  } finally { await first.player.dispose(); }
  const second = await setup();
  try {
    second.player.setDjSettings(mergeDjSettings(defaultDjSettings(), {learning: {mode: 'manual', value: 'off'}}));
    second.player.setTransitionExplore(77);
    await second.player.scheduleMixTo(second.ids[1]!, {bars: 4, anchor: 'song'});
    const record = validateTransitionPlanRecord(second.player.snapshot().mix!.summary!.set!.transition!);
    assert.notEqual(record.learning?.selection, 'learned', 'learning off never uses the priors');
    assert.deepEqual(record.settings?.snapshot.learning, {mode: 'manual', value: 'off'});
  } finally { await second.player.dispose(); }
});
