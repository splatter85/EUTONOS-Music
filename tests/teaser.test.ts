/**
 * EMF-S24: the teaser cue through the real set player, DJ and RecordedSource against the Web Audio call recorder, plus the
 * pure teaser passage renderer. These tests check scheduling calls, rendered passage samples and state only; they prove no
 * browser rendering and no listening.
 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {loadBrowserPack, type LoadedBrowserPack} from '../src/browser-pack.js';
import {CONTROL_VERSION, type ControlRequest} from '../src/control.js';
import {DeterministicDj} from '../src/dj.js';
import {analyzeMixAudio, measureMixLevel, nativeSamplePeak} from '../src/mix-analysis.js';
import type {MixPreparationRuntime} from '../src/mix-transition.js';
import {SmallPlayer, TEASER_FADE_SECONDS} from '../src/player.js';
import {renderFiniteLoop, renderTimePitch} from '../src/time-pitch.js';
import {SPLICE_STEPS} from '../src/web-audio.js';
import {AutonomousPerformer, performerPlan, performerPolicy} from '../web/autonomous-performer.js';
import type {LimiterLoader} from '../web/fx-rack.js';
import {IntentGate, type TeaserAction} from '../web/perform-intents.js';
import {renderTeaserPassage, spanRms, teaserPassageProblem} from '../web/teaser-render.js';
import {ContextDouble, GainDouble, NodeDouble, ParameterDouble, SourceDouble} from './audio-double.js';
import {buildSyntheticSet, decodePcm16, SYNTHETIC_SET} from './helpers/synthetic-set.js';

const RATE = 16000, LATENCY = 24, SPLICE = Math.round(0.01 * RATE);
function audioBuffer(rate: number, channels: Float32Array[]): AudioBuffer {
  return {sampleRate: rate, length: channels[0]!.length, duration: channels[0]!.length / rate, numberOfChannels: channels.length,
    getChannelData: (i: number) => channels[i]!,
    copyToChannel: (source: Float32Array, i: number) => { channels[i]!.set(source); }} as AudioBuffer;
}
class FilterDouble extends NodeDouble {
  type: BiquadFilterType = 'lowpass';
  readonly frequency = new ParameterDouble();
  readonly gain = new ParameterDouble();
  readonly Q = new ParameterDouble();
}
class ConvolverDouble extends NodeDouble { buffer: AudioBuffer | null = null; normalize = true; }
class TeaserContext extends ContextDouble {
  constructor() { super(RATE); }
  createBiquadFilter(): BiquadFilterNode { return new FilterDouble(this.audio) as unknown as BiquadFilterNode; }
  createConvolver(): ConvolverNode { return new ConvolverDouble(this.audio) as unknown as ConvolverNode; }
  createBuffer(count: number, frames: number, rate: number): AudioBuffer {
    return audioBuffer(rate, Array.from({length: count}, () => new Float32Array(frames)));
  }
  override async decodeAudioData(input: ArrayBuffer): Promise<AudioBuffer> {
    const pcm = decodePcm16(new Uint8Array(input));
    return audioBuffer(this.sampleRate, pcm.channels);
  }
  to(frame: number): void { this.advance(Math.max(0, frame / RATE - this.currentTime)); }
}
const runtime: MixPreparationRuntime = {
  analyze: async (from, to) => ({from: analyzeMixAudio(from), to: analyzeMixAudio(to)}),
  render: async (audio, options) => renderTimePitch(audio, options),
  scanPeak: async audio => nativeSamplePeak(audio),
  renderLoop: async (audio, loop, tail, bars, gain) => renderFiniteLoop(audio, loop, tail, bars, gain),
  analyzeOne: async (audio, _signal, options, levelAudio) => ({...analyzeMixAudio(audio, options), level: measureMixLevel(levelAudio ?? audio)}),
};
function fileFetcher(root: string): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    return new Response(new Uint8Array(await readFile(join(root, ...decodeURIComponent(url.pathname).slice(1).split('/')))));
  }) as typeof fetch;
}
async function loadSet(set: Awaited<ReturnType<typeof buildSyntheticSet>>): Promise<LoadedBrowserPack> {
  return loadBrowserPack(new URL('http://localhost/pack/manifest.json'), false, fileFetcher(set.out), {allowUnreviewed: true, set: true});
}
let n = 0;
const req = (body: Record<string, unknown>, revision: number): ControlRequest =>
  ({schemaVersion: CONTROL_VERSION, commandId: `teaser-${++n}`, expectedRevision: revision, source: 'manual', ...body}) as ControlRequest;
const limiter = (context: TeaserContext): LimiterLoader => async () =>
  ({status: 'ready', node: new NodeDouble(context.audio) as unknown as AudioNode, latencyFrames: LATENCY, onFailure: () => undefined});

/** Song 0 (128 BPM, A minor) playing on deck A through the DJ, song 3 (128 BPM, E minor) next; the teaser warm-up done. */
async function teaserSet(useDj = true) {
  const set = await buildSyntheticSet(SYNTHETIC_SET.map(s => ({...s, bars: 32})));
  const loaded = await loadSet(set), context = new TeaserContext();
  const player = new SmallPlayer(context.audio, loaded, null, runtime, undefined, null, {loadLimiter: limiter(context)});
  const ids = SYNTHETIC_SET.map(s => set.idFor(s.id));
  const dj = new DeterministicDj(player, loaded, 'explore', {handoff: 'mix'});
  const rev = () => dj.snapshot().control.revision;
  if (useDj) {
    await dj.request(req({type: 'queueTrack', trackId: ids[0]}, rev()));
    await dj.request(req({type: 'queueTrack', trackId: ids[3]}, rev()));
    await dj.request(req({type: 'transport', action: 'play'}, rev()));
  } else await player.playAsset(ids[0]!);
  context.advance(0.5); dj.snapshot();
  const view = await player.performerOpportunities(ids[3]!);
  assert.ok(view, 'the performer view is ready');
  return {set, loaded, context, player, ids, dj, rev, view};
}
const teaserOf = (assetId: string, startSeconds = 0): TeaserAction =>
  ({kind: 'teaser', side: 'a', slot: 0, beats: 2, assetId, startSeconds, gainDb: -6});

test('teaser passage renderer: own samples through the engage splice, equal-power fade, then the incoming song at gain, never boosted', () => {
  const a = [new Float32Array(4000).map((_, i) => Math.sin(i / 7) * 0.5)], b = [new Float32Array(4000).map((_, i) => Math.cos(i / 5) * 0.8)];
  const spec = {startNative: 1000, incomingStart: 200, frames: 1200, spliceFrames: 160, fadeFrames: 480, gain: 0.5};
  const out = renderTeaserPassage(a, b, spec)[0]!;
  for (const k of [0, 1, 159]) assert.equal(out[k], a[0]![1000 + k], `own sample ${k}`);
  for (const k of [640, 700, 1199]) assert.equal(out[k], Math.fround(0.5 * b[0]![200 + k]!), `incoming sample ${k}`);
  const mid = 160 + 240, u = (240 / 480) * Math.PI / 2;
  assert.ok(Math.abs(out[mid]! - (Math.cos(u) * a[0]![1000 + mid]! + Math.sin(u) * 0.5 * b[0]![200 + mid]!)) < 1e-6, 'equal-power fade');
  // Mono incoming feeds both channels; problems are refused.
  assert.equal(renderTeaserPassage([a[0]!, a[0]!], b, spec).length, 2);
  assert.match(teaserPassageProblem({...spec, gain: 1.5}, 4000, 4000)!, /never boosted/);
  assert.match(teaserPassageProblem({...spec, incomingStart: 3500}, 4000, 4000)!, /incoming song/);
  assert.match(teaserPassageProblem({...spec, frames: 600}, 4000, 4000)!, /too short/);
  assert.ok(Math.abs(spanRms([new Float32Array([1, -1, 1, -1])], 0, 4) - 1) < 1e-12);
});

test('teaser: quantized on the next bar, previews the next song, returns to the shadow position within 1 frame, cancellable', async () => {
  const {set, context, player, ids, dj} = await teaserSet();
  try {
    const old = context.sources.filter(s => s.starts.length === 1 && s.stops.length === 0).at(-1)!;
    const native = old.buffer!.getChannelData(0);
    const now = player.clock.currentFrame, map = player.transport('a')!;
    assert.ok(map.grid.measured, `grid ${map.grid.source}`);
    const result = player.engineTeaser(teaserOf(ids[3]!, 7.5));
    assert.equal(result.status, 'prepared', result.reason);
    const t = result.teaser!;
    assert.equal(t.atFrame, map.nextQuantum(now, 'bar'), 'on the next bar line');
    const b0 = map.beatIndexAt(t.startNative);
    assert.ok(Math.abs(t.exitFrame - t.atFrame - (map.nativeAtBeat(b0 + 2) - map.nativeAtBeat(b0))) <= 0.5, '2 beats long');
    assert.equal(t.shadowNative, t.startNative + t.exitFrame - t.atFrame, 'resumes exactly where the song would have been');
    assert.equal(t.shadowNative, map.sourceAt(t.exitFrame), 'shadow = unteased position (0 frames)');
    const [pass, exit] = context.sources.slice(-2) as [SourceDouble, SourceDouble];
    assert.equal(exit.buffer, old.buffer, 'the exit plays the playing song');
    assert.deepEqual(exit.starts, [{when: t.exitFrame / RATE, offset: t.shadowNative / RATE}], 'exit lands on the shadow within 1 frame');
    assert.deepEqual(pass.stops, [(t.exitFrame + SPLICE) / RATE]);
    // Passage: the song's own samples under the engage splice, then the incoming song (never louder than gain 1).
    const passage = pass.buffer!.getChannelData(0);
    for (const k of [0, 1, SPLICE - 1]) assert.equal(passage[k], native[t.startNative + k]);
    const move = player.snapshot().performance.prepared.find(m => m.kind === 'teaser')!;
    assert.ok(move.teaser && move.teaser.gain > 0 && move.teaser.gain <= 10 ** (-6 / 20) + 1e-9, `gain ${move.teaser?.gain}`);
    const fade = Math.round(TEASER_FADE_SECONDS * RATE), k = SPLICE + fade + 50;
    assert.notEqual(passage[k], native[t.startNative + k], 'the passage plays the next song after the fade');
    // Junctions: equal-gain engage (over identical samples), equal-power exit.
    const exitIn = exit.connections[0] as unknown as GainDouble;
    assert.equal(exitIn.gain.calls.length, SPLICE_STEPS + 1, 'exit is an equal-power splice');
    // The deck is the DJ's while the teaser is prepared; the context says so.
    assert.deepEqual(player.moveOwners(), {a: 'dj', b: 'none'});
    assert.deepEqual(dj.intentContext().moves, {a: 'dj', b: 'none'});
    assert.equal(dj.intentContext().handover, 'none');
    // A second teaser is refused busy; cancel withdraws the first before it is heard and restores the old node.
    assert.match(player.engineTeaser(teaserOf(ids[3]!)).reason, /^busy:/);
    const cancelled = player.cancelEngineTeaser('a');
    assert.equal(cancelled.status, 'cancelled', cancelled.reason);
    assert.equal(player.snapshot().performance.prepared.length, 0);
    assert.deepEqual(player.moveOwners(), {a: 'none', b: 'none'});
    assert.match(player.cancelEngineTeaser('a').reason, /no prepared teaser/);
    // Played out: the teaser engages and the song resumes on the shadow.
    const again = player.engineTeaser(teaserOf(ids[3]!, 7.5));
    assert.equal(again.status, 'prepared', again.reason);
    context.to(again.teaser!.atFrame + 200);
    assert.match(player.cancelEngineTeaser('a').reason, /^too-late:/);
    context.to(again.teaser!.endFrame + 10);
    const audible = player.snapshot().performance.audible[0]!;
    assert.equal(audible.nativeFrame, again.teaser!.shadowNative + (again.teaser!.endFrame + 10 - again.teaser!.exitFrame) - LATENCY,
      'after the teaser the song plays where it would have been');
    assert.equal(audible.lastMove?.kind, 'teaser');
    player.stop();
    await dj.dispose();
  } finally { await set.cleanup(); }
});

test('teaser refusals: a manual move owns the deck, a handover is pending, the pair is not warmed, or the tempi differ', async () => {
  const {set, player, ids, dj, rev, context} = await teaserSet();
  try {
    // Not warmed for this song.
    assert.match(player.engineTeaser(teaserOf(ids[1]!)).reason, /not decoded/);
    // A manual loop owns the deck: the teaser is refused manual-owned and the loop is untouched.
    const loop = player.perform({kind: 'loop', side: 'a', beats: 2, quantize: 'beat'});
    assert.equal(loop.status, 'prepared', loop.reason);
    assert.match(player.engineTeaser(teaserOf(ids[3]!)).reason, /^manual-owned:/);
    assert.deepEqual(player.moveOwners(), {a: 'you', b: 'none'});
    assert.equal(player.perform({kind: 'cancel', side: 'a'}).status, 'cancelled');
    // A scheduled handover: refused busy (and the gate would refuse it before execution).
    const next = await dj.request(req({type: 'nextSong'}, rev()));
    assert.equal(next.execution.status, 'scheduled', next.execution.reason);
    assert.notEqual(player.handoverState(), 'none');
    assert.match(player.engineTeaser(teaserOf(ids[3]!)).reason, /^busy:/);
    const gate = new IntentGate(performerPolicy({echo: true, reverb: true, riser: true, impact: true, teaser: true}), 4);
    const viaDj = dj.engineIntent(gate, {kind: 'teaser-cue', side: 'a', slot: 0, beats: 2, assetId: ids[3]!, startSeconds: 0});
    assert.equal(viaDj.outcome, 'refused');
    assert.ok(viaDj.reason === 'busy' || viaDj.reason === 'no-measured-grid', viaDj.detail);
    // Audible handover: both decks play, refused.
    context.to(dj.snapshot().player.transitionAt!.frame + LATENCY + 32); dj.snapshot();
    assert.equal(player.handoverState(), 'audible');
    assert.match(player.engineTeaser(teaserOf(ids[3]!)).reason, /^busy:/);
    player.stop();
    await dj.dispose();
  } finally { await set.cleanup(); }
  // Tempo: song 1 is 122 BPM, more than 2% from 128.
  const other = await buildSyntheticSet(SYNTHETIC_SET.map(s => ({...s, bars: 32})));
  try {
    const loaded = await loadSet(other), context = new TeaserContext();
    const player = new SmallPlayer(context.audio, loaded, null, runtime, undefined, null, {loadLimiter: limiter(context)});
    const ids = SYNTHETIC_SET.map(s => other.idFor(s.id));
    await player.playAsset(ids[0]!); context.advance(0.5); player.snapshot();
    assert.ok(await player.performerOpportunities(ids[1]!));
    assert.match(player.engineTeaser(teaserOf(ids[1]!)).reason, /more than 2%/);
    player.stop();
  } finally { await other.cleanup(); }
});

test('teaser through the DJ and the gate never overlaps a handover: Next waits for the teaser to finish (plus 2 s)', async () => {
  const {set, player, ids, dj, rev, view} = await teaserSet();
  try {
    const gate = new IntentGate(performerPolicy({echo: true, reverb: true, riser: true, impact: true, teaser: true}), 4);
    const ctx = dj.intentContext();
    assert.equal(ctx.handover, 'none');
    const intent = {kind: 'teaser-cue', side: 'a', slot: 0, beats: 2, assetId: ids[3]!, startSeconds: 7.5} as const;
    const entry = ctx.grids.a === 'analysis' || ctx.grids.a === 'dossier' ? dj.engineIntent(gate, intent)
      : gate.request(intent, {...ctx, grids: {a: 'analysis', b: null}}, () => { throw new Error('no rack'); }, t => player.engineTeaser(t));
    assert.equal(entry.outcome, 'prepared', entry.detail);
    assert.ok(entry.teaser);
    assert.deepEqual(gate.pending(player.clock.currentFrame).map(p => p.id), [entry.id]);
    const next = await dj.request(req({type: 'nextSong'}, rev()));
    assert.equal(next.execution.status, 'scheduled', next.execution.reason);
    const at = dj.snapshot().player.transitionAt!.frame;
    assert.ok(at >= entry.teaser!.endFrame + 2 * RATE, `handover at ${at} after the teaser end ${entry.teaser!.endFrame} plus 2 s`);
    // The performer plan derived from the real hooks is well formed for this pair.
    const plan = performerPlan(view);
    assert.equal(plan.fromAssetId, ids[0]); assert.equal(plan.toAssetId, ids[3]);
    assert.ok(plan.phraseEnds.every(Number.isFinite));
    player.stop();
    await dj.dispose();
  } finally { await set.cleanup(); }
});

test('with the booth setting off the performer adds nothing to the player: no gate calls, no prepared moves or effects', async () => {
  const {set, player, context, dj} = await teaserSet();
  try {
    const performer = new AutonomousPerformer();
    for (let i = 0; i < 40; i++) {
      context.advance(0.25);
      const clock = player.performerClock(), ctx = dj.intentContext();
      performer.tick({frame: ctx.frame, enabled: false, auto: true, hold: ctx.hold, fxOff: ctx.fxOff, manual: false, handover: ctx.handover ?? 'none',
        deck: clock ? {side: clock.side, assetId: clock.assetId, nextBarFrame: clock.nextBarFrame, nextBarSeconds: clock.nextBarSeconds,
          barSeconds: clock.barSeconds, songSeconds: clock.songSeconds, measured: clock.measured} : null, plan: null}, dj);
    }
    assert.deepEqual(performer.record().intents.entries, []);
    const perf = player.snapshot().performance;
    assert.equal(perf.prepared.length, 0);
    assert.equal(perf.rack!.prepared.length + perf.rack!.audible.length, 0);
    player.stop();
    await dj.dispose();
  } finally { await set.cleanup(); }
});
