/**
 * S22 increment 1: beat jump / grid nudge through the real set player, DJ and RecordedSource against the Web Audio
 * call recorder. These tests check scheduling calls and state only; they render no audio and prove no listening.
 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {loadBrowserPack, type LoadedBrowserPack} from '../src/browser-pack.js';
import {CONTROL_VERSION, type ControlRequest, type PerformAction} from '../src/control.js';
import {DeterministicDj} from '../src/dj.js';
import {analyzeMixAudio, measureMixLevel, nativeSamplePeak} from '../src/mix-analysis.js';
import type {MixPreparationRuntime} from '../src/mix-transition.js';
import {SmallPlayer} from '../src/player.js';
import {renderFiniteLoop, renderTimePitch} from '../src/time-pitch.js';
import {SPLICE_STEPS} from '../src/web-audio.js';
import {ContextDouble, GainDouble, NodeDouble, ParameterDouble, SourceDouble} from './audio-double.js';
import {buildSyntheticSet, decodePcm16, SYNTHETIC_SET} from './helpers/synthetic-set.js';

const RATE = 16000;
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
class SetContext extends ContextDouble {
  /** Fault injection: the next created buffer source throws from start(). */
  failNextStart = false;
  constructor() { super(RATE); }
  createBiquadFilter(): BiquadFilterNode { return new FilterDouble(this.audio) as unknown as BiquadFilterNode; }
  createBuffer(count: number, frames: number, rate: number): AudioBuffer {
    return audioBuffer(rate, Array.from({length: count}, () => new Float32Array(frames)));
  }
  override createBufferSource(): AudioBufferSourceNode {
    const node = super.createBufferSource() as unknown as SourceDouble;
    if (this.failNextStart) {
      this.failNextStart = false;
      node.start = () => { throw new Error('InvalidStateError: injected start() failure.'); };
    }
    return node as unknown as AudioBufferSourceNode;
  }
  override async decodeAudioData(input: ArrayBuffer): Promise<AudioBuffer> {
    const pcm = decodePcm16(new Uint8Array(input));
    return audioBuffer(this.sampleRate, pcm.channels);
  }
  /** Moves audio time to exactly `frame` (the clock reads ceil(time * rate)). */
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
  ({schemaVersion: CONTROL_VERSION, commandId: `perform-${++n}`, expectedRevision: revision, source: 'manual', ...body}) as ControlRequest;
const jump = (beats: number, quantize: 'beat' | 'bar' | 'off' = 'beat', side: 'a' | 'b' = 'a'): PerformAction => ({kind: 'jump', side, beats, quantize});

/** The playing deck's buffer source: the one started most recently and not yet told to stop. */
function playingNode(context: SetContext): SourceDouble {
  const live = context.sources.filter(s => s.starts.length === 1 && s.stops.length === 0);
  assert.ok(live.length >= 1, 'a started buffer source');
  return live.at(-1)!;
}
function rampEnd(param: ParameterDouble): {value: number; time: number} {
  const last = param.calls.at(-1)!;
  assert.equal(last.kind, 'ramp');
  return last as {value: number; time: number};
}

async function playing(songIndex = 2) {
  const set = await buildSyntheticSet();
  const loaded = await loadSet(set), context = new SetContext();
  const player = new SmallPlayer(context.audio, loaded, null, runtime);
  const ids = SYNTHETIC_SET.map(s => set.idFor(s.id));
  await player.playAsset(ids[songIndex]!);
  context.advance(0.5);
  player.snapshot();
  return {set, loaded, context, player, ids};
}

test('a beat jump schedules a transactional equal-power splice on the same native buffer, quantized on the audio clock', async () => {
  const {set, context, player} = await playing();
  try {
    const old = playingNode(context), oldStarts = [...old.starts];
    const now = player.clock.currentFrame;
    const map = player.transport('a')!;
    assert.ok(map, 'the playing deck has a transport map');
    assert.equal(map.grid.source, 'requested', 'no settled analysis yet: the requested grid, labelled');
    const result = player.perform(jump(4, 'bar'));
    assert.equal(result.status, 'prepared', result.reason);
    const move = result.move!;
    assert.ok(move.atFrame >= now + Math.ceil(0.1 * RATE), 'at least 100 ms ahead on the audio clock');
    assert.equal(move.atFrame, map.nextQuantum(now, 'bar'), 'on the next bar line');
    assert.equal(move.toNative, map.jumpTarget(move.fromNative, 4));
    assert.ok(map.phaseErrorFrames(move.fromNative, move.toNative) <= 1);
    const splice = Math.round(0.01 * RATE);
    assert.equal(move.spliceEndFrame, move.atFrame + splice);
    // New node: same native buffer, start(at, target). Old node: stop(at + splice). Nothing else moved.
    const next = context.sources.at(-1)!;
    assert.notEqual(next, old);
    assert.equal(next.buffer, old.buffer, 'the same native AudioBuffer');
    assert.deepEqual(next.starts, [{when: move.atFrame / RATE, offset: move.toNative / RATE}]);
    assert.deepEqual(old.stops, [(move.atFrame + splice) / RATE]);
    assert.deepEqual(old.starts, oldStarts, 'the old node keeps its original start');
    // Complementary equal-power gains, 1 -> 0 and 0 -> 1 over exactly the splice.
    const outGain = old.connections[0] as unknown as GainDouble, inGain = next.connections[0] as unknown as GainDouble;
    assert.ok(outGain instanceof GainDouble && inGain instanceof GainDouble);
    assert.equal(old.connections.length, 1); assert.equal(next.connections.length, 1);
    assert.deepEqual(outGain.connections, inGain.connections, 'both lanes feed the same source gain (2 inputs)');
    const outCalls = outGain.gain.calls, inCalls = inGain.gain.calls;
    assert.deepEqual(outCalls[0], {kind: 'set', value: 1, time: move.atFrame / RATE});
    assert.deepEqual(inCalls[0], {kind: 'set', value: 0, time: move.atFrame / RATE});
    assert.equal(outCalls.length, SPLICE_STEPS + 1); assert.equal(inCalls.length, SPLICE_STEPS + 1);
    for (let i = 1; i <= SPLICE_STEPS; i++) {
      const o = outCalls[i] as {value: number; time: number}, k = inCalls[i] as {value: number; time: number};
      assert.equal(o.time, k.time);
      assert.ok(Math.abs(o.value * o.value + k.value * k.value - 1) < 1e-12, 'equal power at every breakpoint');
    }
    assert.deepEqual(rampEnd(outGain.gain), {kind: 'ramp', value: 0, time: (move.atFrame + splice) / RATE});
    assert.deepEqual(rampEnd(inGain.gain), {kind: 'ramp', value: 1, time: (move.atFrame + splice) / RATE});
    // Requested / prepared / audible stay distinct: prepared before it fires, audible afterwards.
    const perf = player.snapshot().performance;
    assert.equal(perf.requested?.status, 'prepared');
    assert.equal(perf.prepared.length, 1);
    assert.equal(perf.audible[0]!.lastMove, null, 'not audible yet');
    assert.equal(perf.audible[0]!.gridSource, 'requested');
    context.to(move.atFrame);
    const deck = player.deckSnapshot()!.a;
    assert.ok(Math.abs(deck.positionSeconds * RATE - move.toNative) <= 1, `deck position ${deck.positionSeconds * RATE} vs ${move.toNative}`);
    const fired = player.snapshot().performance, audible = fired.audible[0]!;
    assert.equal(fired.prepared.length, 0);
    assert.equal(audible.lastMove?.toNative, move.toNative);
    assert.ok(Math.abs(audible.nativeFrame - move.toNative) <= 1);
    // The song now ends at the new place in the recording.
    assert.equal(player.snapshot().voices[0]!.endFrame, move.atFrame + next.buffer!.length - move.toNative);
    // A second jump waits for the splice to finish, then chains from the new node.
    assert.equal(player.perform(jump(1, 'off')).status, 'refused');
    context.to(move.spliceEndFrame);
    const second = player.perform(jump(-2, 'beat'));
    assert.equal(second.status, 'prepared', second.reason);
    assert.ok(Math.abs(second.move!.fromNative - (move.toNative + second.move!.atFrame - move.atFrame)) <= 0);
    player.stop();
  } finally { await set.cleanup(); }
});

test('a native start() failure rolls everything back and the old node keeps playing unchanged', async () => {
  const {set, context, player} = await playing();
  try {
    const old = playingNode(context);
    const before = {connections: [...old.connections], stops: [...old.stops], end: player.snapshot().voices[0]!.endFrame,
      sources: context.sources.length};
    context.failNextStart = true;
    const result = player.perform(jump(4, 'beat'));
    assert.equal(result.status, 'refused');
    assert.match(result.reason, /injected start\(\) failure.*keeps playing unchanged/);
    assert.deepEqual(old.stops, before.stops, 'no stop was left on the old node');
    assert.deepEqual(old.connections, before.connections, 'old node routed straight to its source gain again');
    const created = context.sources.slice(before.sources);
    assert.equal(created.length, 1);
    assert.equal(created[0]!.connections.length, 0, 'the failed node was disconnected');
    const snap = player.snapshot();
    assert.equal(snap.voices[0]!.endFrame, before.end);
    assert.equal(snap.performance.prepared.length, 0);
    assert.equal(snap.performance.requested?.status, 'refused');
    // State is unchanged: the next jump works normally.
    assert.equal(player.perform(jump(4, 'beat')).status, 'prepared');
    player.stop();
  } finally { await set.cleanup(); }
});

test('refusals: not performance-ready, target outside [0, native - 1 bar], busy deck, and a nudge at its limit', async () => {
  const set = await buildSyntheticSet();
  try {
    const loaded = await loadSet(set), context = new SetContext();
    const player = new SmallPlayer(context.audio, loaded, null, runtime);
    const ids = SYNTHETIC_SET.map(s => set.idFor(s.id));
    assert.match(player.perform(jump(1)).reason, /no song/);
    await player.playAsset(ids[0]!);
    // Scheduled, not started yet.
    assert.match(player.perform(jump(1)).reason, /not started/);
    assert.match(player.performanceReady('a')!, /not started/);
    context.advance(0.5); player.snapshot();
    assert.equal(player.performanceReady('a'), null);
    const back = player.perform(jump(-16, 'beat'));
    assert.equal(back.status, 'refused');
    assert.match(back.reason, /leave the song/);
    // Near the end: +16 beats would pass native length - 1 bar.
    const end = player.snapshot().voices[0]!.endFrame;
    context.to(end - 4 * RATE);
    assert.match(player.perform(jump(16, 'beat')).reason, /leave the song/);
    assert.equal(player.snapshot().performance.prepared.length, 0);
    assert.equal(player.snapshot().performance.requested?.status, 'refused');
    // Grid nudge: 5 ms steps up to the hot-cue bound of 50 ms, persisted per song (by file hash).
    const sha = loaded.pack.assets.find(a => a.id === ids[0])!.file.sha256;
    for (let i = 1; i <= 10; i++) assert.equal(player.perform({kind: 'nudge', side: 'a', steps: 1}).status, 'applied');
    assert.equal(player.gridOffsetOf(sha), 10 * Math.round(0.005 * RATE));
    assert.match(player.perform({kind: 'nudge', side: 'a', steps: 1}).reason, /50 ms limit/);
    assert.equal(player.snapshot().performance.audible[0]!.gridOffsetMs, 50);
    assert.equal(player.transport('a')!.grid.offsetFrames, 800);
    // Cancel with nothing prepared, and Deck B without a song.
    assert.match(player.perform({kind: 'cancel', side: 'a'}).reason, /No prepared jump/);
    assert.match(player.perform(jump(1, 'beat', 'b')).reason, /Deck B has no song/);
    player.stop();
    assert.match(player.perform(jump(1)).reason, /no song/);
  } finally { await set.cleanup(); }
});

test('a prepared jump is visible before it fires and cancellable through the DJ; the old node plays to its own end again', async () => {
  const set = await buildSyntheticSet();
  try {
    const loaded = await loadSet(set), context = new SetContext();
    const player = new SmallPlayer(context.audio, loaded, null, runtime);
    const dj = new DeterministicDj(player, loaded, 'explore', {handoff: 'mix'});
    const ids = SYNTHETIC_SET.map(s => set.idFor(s.id)), rev = () => dj.snapshot().control.revision;
    await dj.request(req({type: 'queueTrack', trackId: ids[2]}, rev()));
    await dj.request(req({type: 'transport', action: 'play'}, rev()));
    context.advance(0.5); dj.snapshot();
    const old = playingNode(context), natural = player.snapshot().voices[0]!.endFrame;
    const prepared = await dj.request(req({type: 'perform', action: jump(8, 'bar')}, rev()));
    assert.equal(prepared.execution.status, 'applied', prepared.execution.reason);
    assert.match(prepared.execution.reason, /prepared on the next bar.*requested grid/);
    const snap = dj.snapshot().player.performance;
    assert.equal(snap.prepared.length, 1);
    assert.ok(snap.prepared[0]!.atFrame > dj.snapshot().player.currentFrame);
    const cancelled = await dj.request(req({type: 'perform', action: {kind: 'cancel', side: 'a'}}, rev()));
    assert.equal(cancelled.execution.status, 'applied', cancelled.execution.reason);
    assert.equal(dj.snapshot().player.performance.prepared.length, 0);
    assert.equal(dj.snapshot().player.performance.requested?.status, 'cancelled');
    assert.equal(old.stops.at(-1), natural / RATE, 'the last stop() again ends the old node at its natural end');
    assert.equal(dj.snapshot().player.voices[0]!.endFrame, natural);
    const next = context.sources.at(-1)!;
    assert.equal(next.connections.length, 0, 'the withdrawn node is disconnected');
    // Automation may not perform.
    const auto = await dj.request({...req({type: 'perform', action: jump(1)}, rev()), source: 'automation'} as ControlRequest);
    assert.equal(auto.receipt.status, 'rejected');
    await dj.dispose();
  } finally { await set.cleanup(); }
});

test('Auto/Next scheduled but not audible + jump: the handover is cancelled and re-planned from the new playhead, once', async () => {
  const set = await buildSyntheticSet();
  try {
    const loaded = await loadSet(set), context = new SetContext();
    const player = new SmallPlayer(context.audio, loaded, null, runtime);
    const dj = new DeterministicDj(player, loaded, 'explore', {handoff: 'mix'});
    const ids = SYNTHETIC_SET.map(s => set.idFor(s.id)), rev = () => dj.snapshot().control.revision;
    await dj.request(req({type: 'queueTrack', trackId: ids[2]}, rev()));
    await dj.request(req({type: 'queueTrack', trackId: ids[0]}, rev()));
    await dj.request(req({type: 'transport', action: 'play'}, rev()));
    context.advance(0.5); dj.snapshot();
    // Auto's step: an 'entry' anchored Next.
    dj.setSetBoundary({bars: 4, anchor: 'entry'});
    const next = await dj.request(req({type: 'nextSong'}, rev()));
    assert.equal(next.execution.status, 'scheduled', next.execution.reason);
    const before = dj.snapshot();
    const exitBefore = before.player.transitionAt!.frame;
    assert.equal(before.player.transition, 'scheduled');
    const requests = before.control.requested.nextRequests;
    const jumped = await dj.request(req({type: 'perform', action: jump(8, 'bar')}, rev()));
    assert.equal(jumped.execution.status, 'applied', jumped.execution.reason);
    assert.match(jumped.execution.reason, /re-planned from the new playhead/);
    const after = dj.snapshot();
    assert.equal(dj.nextArmed, true, 'the same Next stays armed: Auto does not step again');
    assert.equal(after.control.requested.nextRequests, requests, 'no second Next was requested');
    assert.equal(after.pending?.commandId, next.receipt.commandId, 'the same Next command owns the re-planned handover');
    assert.equal(dj.operation(next.receipt.commandId)?.execution.status, 'scheduled');
    assert.equal(after.player.transition, 'scheduled');
    const move = after.player.performance.prepared[0]!;
    assert.ok(move, 'the jump is prepared');
    const summary = after.player.mix!.summary!;
    assert.ok(summary.fromExitFrame - 0 >= move.toNative, `new exit ${summary.fromExitFrame} >= new position ${move.toNative}`);
    // The new effect frame lies after the splice, and maps through the new playhead.
    const effect = after.player.mix!.earliestEffect!.frame;
    assert.ok(effect >= move.spliceEndFrame, 'the handover effect waits for the splice');
    assert.notEqual(after.player.transitionAt!.frame, exitBefore);
    // The re-planned handover runs: B enters and the set continues normally.
    context.to(after.pending!.end!.frame + 16);
    const done = dj.snapshot();
    assert.equal(done.player.now.at(-1), ids[0]);
    assert.equal(dj.nextArmed, false);
    await dj.dispose();
  } finally { await set.cleanup(); }
});

test('once a handover is audible, playhead moves are refused on both decks; a nudge is still allowed', async () => {
  const set = await buildSyntheticSet();
  try {
    const loaded = await loadSet(set), context = new SetContext();
    const player = new SmallPlayer(context.audio, loaded, null, runtime);
    const dj = new DeterministicDj(player, loaded, 'explore', {handoff: 'mix'});
    const ids = SYNTHETIC_SET.map(s => set.idFor(s.id)), rev = () => dj.snapshot().control.revision;
    await dj.request(req({type: 'queueTrack', trackId: ids[2]}, rev()));
    await dj.request(req({type: 'queueTrack', trackId: ids[0]}, rev()));
    await dj.request(req({type: 'transport', action: 'play'}, rev()));
    context.advance(0.5); dj.snapshot();
    const next = await dj.request(req({type: 'nextSong'}, rev()));
    assert.equal(next.execution.status, 'scheduled', next.execution.reason);
    const effect = dj.snapshot().player.mix!.earliestEffect!.frame, transitionAt = dj.snapshot().player.transitionAt!.frame;
    context.to(effect + 32);
    for (const side of ['a', 'b'] as const) {
      const refused = await dj.request(req({type: 'perform', action: jump(4, 'beat', side)}, rev()));
      assert.equal(refused.execution.status, 'blocked', side);
      assert.match(refused.execution.reason, /handover is audible/);
    }
    assert.equal(dj.snapshot().player.performance.requested?.status, 'refused');
    assert.equal(dj.snapshot().player.performance.prepared.length, 0);
    const nudge = await dj.request(req({type: 'perform', action: {kind: 'nudge', side: 'a', steps: -1}}, rev()));
    assert.equal(nudge.execution.status, 'applied', nudge.execution.reason);
    assert.equal(dj.snapshot().pending?.commandId, next.receipt.commandId, 'the handover was not disturbed');
    assert.equal(dj.snapshot().player.transitionAt!.frame, transitionAt);
    await dj.dispose();
  } finally { await set.cleanup(); }
});

test('a jump while Next is preparing invalidates the preparation and re-selects from the new playhead', async () => {
  const set = await buildSyntheticSet();
  try {
    const loaded = await loadSet(set), context = new SetContext();
    const player = new SmallPlayer(context.audio, loaded, null, runtime);
    const dj = new DeterministicDj(player, loaded, 'explore', {handoff: 'mix'});
    const ids = SYNTHETIC_SET.map(s => set.idFor(s.id)), rev = () => dj.snapshot().control.revision;
    await dj.request(req({type: 'queueTrack', trackId: ids[2]}, rev()));
    await dj.request(req({type: 'queueTrack', trackId: ids[0]}, rev()));
    await dj.request(req({type: 'transport', action: 'play'}, rev()));
    context.advance(0.5); dj.snapshot();
    const nextRequest = req({type: 'nextSong'}, rev());
    const pendingNext = dj.request(nextRequest); // preparing (decode + analysis are async)
    const jumped = await dj.request(req({type: 'perform', action: jump(4, 'bar')}, rev()));
    await pendingNext;
    assert.equal(jumped.execution.status, 'applied', JSON.stringify(dj.operation(nextRequest.commandId)));
    assert.match(jumped.execution.reason, /re-planned/, JSON.stringify(dj.operation(nextRequest.commandId)));
    const snap = dj.snapshot();
    assert.equal(snap.player.transition, 'scheduled');
    assert.ok(snap.player.mix!.earliestEffect!.frame >= snap.player.performance.prepared[0]!.spliceEndFrame);
    assert.equal(dj.nextArmed, true);
    await dj.dispose();
  } finally { await set.cleanup(); }
});
