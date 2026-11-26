/**
 * S22 increment 2b: hot cues, slip loops, beat rolls and the live nudge through the real set player, DJ and
 * RecordedSource against the Web Audio call recorder, plus the pure loop passage renderer. These tests check
 * scheduling calls, rendered passage samples and state only; they prove no browser rendering and no listening.
 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {loadBrowserPack, type LoadedBrowserPack} from '../src/browser-pack.js';
import {CONTROL_VERSION, ControlContract, validPerformAction, type ControlRequest, type PerformAction} from '../src/control.js';
import {DeterministicDj} from '../src/dj.js';
import {analyzeMixAudio, measureMixLevel, nativeSamplePeak} from '../src/mix-analysis.js';
import type {MixPreparationRuntime} from '../src/mix-transition.js';
import {LOOP_CAP_BEATS, ROLL_CAP_BEATS, SmallPlayer} from '../src/player.js';
import {renderFiniteLoop, renderTimePitch} from '../src/time-pitch.js';
import {liveBendFrames, SPLICE_STEPS} from '../src/web-audio.js';
import {HotCueStore, type KeyValueStorage} from '../web/hot-cue-store.js';
import {loopAudibleNative, loopPassageProblem, loopRepStart, renderLoopPassage} from '../web/loop-render.js';
import {ContextDouble, GainDouble, NodeDouble, ParameterDouble, SourceDouble} from './audio-double.js';
import {buildSyntheticSet, decodePcm16, SYNTHETIC_SET} from './helpers/synthetic-set.js';

const RATE = 16000;
const SPLICE = Math.round(0.01 * RATE);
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
class MemoryStorage implements KeyValueStorage {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  setItem(key: string, value: string): void { this.map.set(key, value); }
}
let n = 0;
const req = (body: Record<string, unknown>, revision: number): ControlRequest =>
  ({schemaVersion: CONTROL_VERSION, commandId: `perform2b-${++n}`, expectedRevision: revision, source: 'manual', ...body}) as ControlRequest;

function playingNode(context: SetContext): SourceDouble {
  const live = context.sources.filter(s => s.starts.length === 1 && s.stops.length === 0);
  assert.ok(live.length >= 1, 'a started buffer source');
  return live.at(-1)!;
}

async function playing(songIndex = 2, storage: KeyValueStorage = new MemoryStorage()) {
  const set = await buildSyntheticSet();
  const loaded = await loadSet(set), context = new SetContext();
  const player = new SmallPlayer(context.audio, loaded, null, runtime);
  const store = new HotCueStore({endpoint: null, storage});
  player.setHotCueStore(store);
  const ids = SYNTHETIC_SET.map(s => set.idFor(s.id));
  await player.playAsset(ids[songIndex]!);
  context.advance(0.5);
  player.snapshot();
  const asset = loaded.pack.assets.find(a => a.id === ids[songIndex])!;
  return {set, loaded, context, player, ids, store, sha: asset.file.sha256, fileRate: asset.file.sample_rate};
}

test('cue set snaps to the nearest beat/bar (or not), persists through the hot cue store and survives a reload', async () => {
  const storage = new MemoryStorage();
  const {set, context, player, store, sha, fileRate} = await playing(2, storage);
  try {
    const now = player.clock.currentFrame, map = player.transport('a')!;
    const here = map.sourceAt(now);
    const beatLine = Math.round(map.nativeAtBeat(Math.round(map.beatIndexAt(here))));
    const barLine = Math.round(map.nativeAtBeat(Math.round(map.beatIndexAt(here) / 4) * 4));
    for (const [slot, snap, expected] of [[0, 'beat', beatLine], [1, 'bar', barLine], [2, 'none', here]] as const) {
      const done = player.perform({kind: 'cue-set', side: 'a', slot, snap});
      assert.equal(done.status, 'applied', done.reason);
      const cue = store.get(sha)!.slots.find(s => s.slot === slot)!;
      assert.equal(cue.frame, Math.round(expected * fileRate / RATE), `${snap} cue frame`);
      assert.equal(cue.snap, snap);
      assert.equal(cue.gridSource, 'requested', 'no measured grid: labelled requested');
    }
    assert.ok(Math.abs(map.beatIndexAt(beatLine) - Math.round(map.beatIndexAt(beatLine))) * map.beatFrames <= 1, 'on a beat line');
    assert.ok(Math.abs(map.beatIndexAt(barLine) / 4 - Math.round(map.beatIndexAt(barLine) / 4)) * map.barFrames <= 1, 'on a bar line');
    // A cue edit never touches audio.
    assert.equal(context.sources.length, 1);
    // Round trip: a fresh store on the same storage holds the same cues.
    const reloaded = new HotCueStore({endpoint: null, storage});
    assert.deepEqual(reloaded.get(sha)!.slots.map(s => [s.slot, s.frame, s.snap]), store.get(sha)!.slots.map(s => [s.slot, s.frame, s.snap]));
    // Clear: gone from the store; clearing an empty slot is refused.
    assert.equal(player.perform({kind: 'cue-clear', side: 'a', slot: 2}).status, 'applied');
    assert.equal(store.get(sha)!.slots.some(s => s.slot === 2), false);
    assert.match(player.perform({kind: 'cue-clear', side: 'a', slot: 2}).reason, /empty/);
    assert.match(player.perform({kind: 'cue-trigger', side: 'a', slot: 5, quantize: 'beat'}).reason, /empty/);
    // Without a store, hot cues are refused (no second store is invented).
    player.setHotCueStore(null);
    assert.match(player.perform({kind: 'cue-set', side: 'a', slot: 3, snap: 'beat'}).reason, /cue store/);
    player.stop();
  } finally { await set.cleanup(); }
});

test('cue trigger: a quantized jump through the equal-power splice, landing in phase within 1 frame', async () => {
  const {set, context, player, store, sha, fileRate} = await playing();
  try {
    assert.equal(player.perform({kind: 'cue-set', side: 'a', slot: 0, snap: 'beat'}).status, 'applied');
    context.advance(3); player.snapshot();
    const old = playingNode(context), now = player.clock.currentFrame, map = player.transport('a')!;
    const result = player.perform({kind: 'cue-trigger', side: 'a', slot: 0, quantize: 'beat'});
    assert.equal(result.status, 'prepared', result.reason);
    const move = result.move!, cueNative = Math.round(store.get(sha)!.slots[0]!.frame * RATE / fileRate);
    assert.equal(move.kind, 'cue'); assert.equal(move.slot, 0);
    assert.equal(move.atFrame, map.nextQuantum(now, 'beat'), 'on the next beat line');
    assert.equal(move.toNative, cueNative);
    assert.ok(map.phaseErrorFrames(move.fromNative, move.toNative) <= 1, 'cue lands in beat phase within 1 frame');
    const next = context.sources.at(-1)!;
    assert.equal(next.buffer, old.buffer, 'the same native buffer');
    assert.deepEqual(next.starts, [{when: move.atFrame / RATE, offset: cueNative / RATE}]);
    assert.deepEqual(old.stops, [(move.atFrame + SPLICE) / RATE]);
    const outGain = old.connections[0] as unknown as GainDouble, inGain = next.connections[0] as unknown as GainDouble;
    assert.equal(outGain.gain.calls.length, SPLICE_STEPS + 1); assert.equal(inGain.gain.calls.length, SPLICE_STEPS + 1);
    assert.deepEqual(outGain.connections, inGain.connections, 'two inputs into the source gain');
    // Prepared, then audible.
    assert.equal(player.snapshot().performance.prepared[0]?.kind, 'cue');
    context.to(move.atFrame);
    const audible = player.snapshot().performance.audible[0]!;
    assert.equal(audible.lastMove?.kind, 'cue');
    assert.ok(Math.abs(audible.nativeFrame - cueNative) <= 1);
    // Cancellable before it fires (a second trigger, cancelled).
    context.to(move.spliceEndFrame);
    const again = player.perform({kind: 'cue-trigger', side: 'a', slot: 0, quantize: 'bar'});
    assert.equal(again.status, 'prepared', again.reason);
    assert.equal(player.perform({kind: 'cancel', side: 'a'}).status, 'cancelled');
    player.stop();
  } finally { await set.cleanup(); }
});

test('slip loop: pre-rendered passage, equal-gain engage, shadow exit within 1 frame of where the song would be', async () => {
  const {set, context, player} = await playing();
  try {
    const old = playingNode(context), native = old.buffer!.getChannelData(0);
    const now = player.clock.currentFrame, map = player.transport('a')!;
    const result = player.perform({kind: 'loop', side: 'a', beats: 2, quantize: 'beat'});
    assert.equal(result.status, 'prepared', result.reason);
    const move = result.move!;
    assert.equal(move.atFrame, map.nextQuantum(now, 'beat'));
    assert.equal(move.capBeats, LOOP_CAP_BEATS, 'auto-exit after 8 bars');
    const period = 2 * map.beatFrames;
    const b0 = map.beatIndexAt(move.fromNative);
    assert.ok(Math.abs(move.periodFrames! - (map.nativeAtBeat(b0 + 2) - map.nativeAtBeat(b0))) < 1e-6, "period from the local grid");
    assert.ok(Math.abs(move.periodFrames! - period) <= 0.5);
    // Shadow: the exit plays exactly what the song would have played there without the loop.
    assert.equal(move.exitNative, map.sourceAt(move.exitFrame!), 'shadow exit = unlooped position (0 frames)');
    assert.ok(Math.abs(move.exitNative! - map.nativeAtBeat(map.beatIndexAt(move.fromNative) + LOOP_CAP_BEATS)) <= 1, 'exit on the 8-bar line');
    const [pass, exit] = context.sources.slice(-2) as [SourceDouble, SourceDouble];
    assert.deepEqual(pass.starts, [{when: move.atFrame / RATE, offset: 0}]);
    assert.deepEqual(pass.stops, [(move.exitFrame! + SPLICE) / RATE]);
    assert.equal(exit.buffer, old.buffer, 'the exit plays the native buffer');
    assert.deepEqual(exit.starts, [{when: move.exitFrame! / RATE, offset: move.exitNative! / RATE}]);
    assert.deepEqual(old.stops, [(move.atFrame + SPLICE) / RATE]);
    // Passage: repetition j starts at round(j * period) with the loop start's native samples (no drift).
    const passage = pass.buffer!.getChannelData(0), seam = Math.round(0.005 * RATE);
    for (const j of [0, 1, 5, 11]) {
      const r0 = loopRepStart(j, move.periodFrames!);
      for (const k of [0, 1, 100, 1000]) assert.equal(passage[r0 + k], native[move.fromNative + k], `rep ${j} frame ${k}`);
    }
    assert.notEqual(passage[loopRepStart(1, move.periodFrames!) - seam + 1], native[move.fromNative + loopRepStart(1, move.periodFrames!) - seam + 1], 'seam is crossfaded');
    // Junctions: (passage, exit) -> loop mix; (old, loop mix) -> source gain. Engage is equal-gain (linear).
    const passIn = pass.connections[0] as unknown as GainDouble, exitIn = exit.connections[0] as unknown as GainDouble;
    const outGain = old.connections[0] as unknown as GainDouble;
    assert.equal(passIn.connections[0], exitIn.connections[0], 'passage and exit share the loop mix (2 inputs)');
    const loopMix = passIn.connections[0] as unknown as GainDouble;
    assert.deepEqual(loopMix.connections, outGain.connections, 'loop mix and old path share the source gain (2 inputs)');
    assert.deepEqual(outGain.gain.calls, [{kind: 'set', value: 1, time: move.atFrame / RATE}, {kind: 'ramp', value: 0, time: (move.atFrame + SPLICE) / RATE}]);
    assert.deepEqual(passIn.gain.calls.slice(0, 2), [{kind: 'set', value: 0, time: move.atFrame / RATE}, {kind: 'ramp', value: 1, time: (move.atFrame + SPLICE) / RATE}]);
    assert.equal(exitIn.gain.calls.length, SPLICE_STEPS + 1, 'exit is an equal-power splice');
    // Requested / prepared / audible.
    let perf = player.snapshot().performance;
    assert.equal(perf.prepared[0]?.kind, 'loop'); assert.equal(perf.audible[0]!.loop, null);
    const mid = move.atFrame + Math.round(2.5 * period);
    context.to(mid);
    perf = player.snapshot().performance;
    assert.equal(perf.prepared.length, 0);
    const loop = perf.audible[0]!.loop!;
    assert.ok(loop, 'loop audible');
    assert.equal(loop.shadowNative, move.fromNative + mid - move.atFrame, 'shadow keeps advancing');
    assert.equal(loop.audibleNative, loopAudibleNative(mid - move.atFrame, {startNative: move.fromNative, periodFrames: move.periodFrames!}));
    assert.ok(loop.audibleNative < move.fromNative + period, 'the loop plays inside its repetition');
    assert.match(perf.audible[0]!.notReady!, /loop or roll is playing/);
    assert.match(player.perform({kind: 'jump', side: 'a', beats: 4, quantize: 'beat'}).reason, /release it first/);
    // Release: the exit moves to the next beat line, still on the shadow.
    const released = player.perform({kind: 'release', side: 'a'});
    assert.equal(released.status, 'prepared', released.reason);
    const rel = released.move!;
    const relMap = player.transport('a')!;
    assert.equal(rel.exitFrame, relMap.nextQuantum(mid, 'beat'), 'release on the next beat line of the shadow');
    assert.equal(rel.exitNative, move.fromNative + rel.exitFrame! - move.atFrame, 'release exit = shadow');
    const exit2 = context.sources.at(-1)!;
    assert.deepEqual(exit2.starts, [{when: rel.exitFrame! / RATE, offset: rel.exitNative! / RATE}]);
    assert.equal(exit.connections.length, 0, 'the withdrawn auto-exit node is disconnected');
    assert.equal(pass.stops.at(-1), (rel.exitFrame! + SPLICE) / RATE, 'last stop() ends the passage after the new exit');
    assert.match(player.perform({kind: 'release', side: 'a'}).reason, /already released/);
    context.to(rel.exitFrame! + SPLICE);
    perf = player.snapshot().performance;
    assert.equal(perf.audible[0]!.loop, null);
    assert.equal(perf.audible[0]!.lastMove?.kind, 'loop');
    assert.equal(perf.audible[0]!.nativeFrame, rel.exitNative! + SPLICE);
    // The deck takes a new move after the loop.
    assert.equal(player.perform({kind: 'jump', side: 'a', beats: 4, quantize: 'beat'}).status, 'prepared');
    player.stop();
  } finally { await set.cleanup(); }
});

test('slip loop cap: a forgotten loop auto-exits after 8 bars on the shadow; cancel before engage restores the old node', async () => {
  const {set, context, player} = await playing();
  try {
    const old = playingNode(context), natural = player.snapshot().voices[0]!.endFrame;
    const loop = player.perform({kind: 'loop', side: 'a', beats: 1, quantize: 'bar'});
    assert.equal(loop.status, 'prepared', loop.reason);
    // Cancel before it engages: the old node again plays to its own end.
    assert.equal(player.perform({kind: 'cancel', side: 'a'}).status, 'cancelled');
    assert.equal(old.stops.at(-1), natural / RATE);
    assert.equal(old.connections.length, 1);
    assert.equal(player.snapshot().performance.prepared.length, 0);
    const move = player.perform({kind: 'loop', side: 'a', beats: 4, quantize: 'beat'}).move!;
    assert.ok(move);
    const map = player.transport('a')!;
    context.to(move.exitFrame! - 64);
    assert.ok(player.snapshot().performance.audible[0]!.loop, 'still looping just before the cap');
    context.to(move.exitFrame! + SPLICE);
    const audible = player.snapshot().performance.audible[0]!;
    assert.equal(audible.loop, null, 'auto-exited');
    assert.equal(audible.lastMove?.released, false);
    assert.equal(audible.nativeFrame, map.sourceAt(move.exitFrame! + SPLICE), 'resumed where the song would have been');
    assert.equal(move.exitFrame! - move.atFrame, move.exitNative! - move.fromNative);
    assert.ok(Math.abs((move.exitNative! - move.fromNative) - LOOP_CAP_BEATS * map.beatFrames) <= 1, '8 bars');
    // Cancel on an engaged loop means release.
    const again = player.perform({kind: 'loop', side: 'a', beats: 0.5, quantize: 'beat'}).move!;
    context.to(again.atFrame + SPLICE + 10);
    const cancelled = player.perform({kind: 'cancel', side: 'a'});
    assert.equal(cancelled.status, 'prepared', cancelled.reason);
    assert.equal(cancelled.move?.released, true);
    player.stop();
  } finally { await set.cleanup(); }
});

test('beat roll: engages on its subdivision line, repeats 1/4 beat, releases on the next subdivision line, caps at 1 bar', async () => {
  const {set, context, player} = await playing();
  try {
    const now = player.clock.currentFrame, map = player.transport('a')!;
    const roll = player.perform({kind: 'roll', side: 'a', division: 4});
    assert.equal(roll.status, 'prepared', roll.reason);
    const move = roll.move!;
    const startBeat = map.beatIndexAt(move.fromNative);
    assert.ok(Math.abs(startBeat * 4 - Math.round(startBeat * 4)) * map.beatFrames / 4 <= 1, 'on a 1/4-beat line');
    assert.ok(move.atFrame >= now + Math.ceil(0.1 * RATE));
    assert.ok(Math.abs(move.periodFrames! - map.beatFrames / 4) <= 0.5);
    assert.equal(move.capBeats, ROLL_CAP_BEATS);
    assert.ok(Math.abs((move.exitNative! - move.fromNative) - ROLL_CAP_BEATS * map.beatFrames) <= 1, '1 bar cap');
    assert.equal(move.exitNative, map.sourceAt(move.exitFrame!), 'shadow exit');
    context.to(move.atFrame + Math.round(map.beatFrames));
    const released = player.perform({kind: 'release', side: 'a'});
    assert.equal(released.status, 'prepared', released.reason);
    const exitBeat = map.beatIndexAt(released.move!.exitNative!);
    assert.ok(Math.abs(exitBeat * 4 - Math.round(exitBeat * 4)) * map.beatFrames / 4 <= 1, 'release on a 1/4-beat line');
    assert.ok(released.move!.exitFrame! - player.clock.currentFrame >= Math.ceil(0.1 * RATE));
    assert.ok(released.move!.exitFrame! - player.clock.currentFrame <= Math.ceil(0.1 * RATE) + map.beatFrames / 4 + 1, 'within one subdivision after the lead');
    context.to(released.move!.exitFrame! + SPLICE);
    assert.equal(player.snapshot().performance.audible[0]!.lastMove?.kind, 'roll');
    player.stop();
  } finally { await set.cleanup(); }
});

test('live nudge: a dyadic speed bend of at most 2%, bounded to +-50 ms, memory only, and a smooth reset', async () => {
  const {set, context, player, store, sha} = await playing();
  try {
    const step = Math.round(0.005 * RATE), limit = Math.round(0.05 * RATE);
    const node = playingNode(context), map = player.transport('a')!;
    const done = player.perform({kind: 'live-nudge', side: 'a', steps: 1});
    assert.equal(done.status, 'prepared', done.reason);
    const move = done.move!, bend = liveBendFrames(step);
    assert.equal(move.atFrame % 128, 0); assert.equal(bend % 128, 0);
    assert.ok(step / bend <= 0.02);
    assert.deepEqual(node.playbackRate.calls.slice(-2), [{kind: 'set', value: 1 + step / bend, time: move.atFrame / RATE}, {kind: 'set', value: 1, time: (move.atFrame + bend) / RATE}]);
    assert.equal(move.toNative, map.sourceAt(move.atFrame + bend) + step);
    context.to(move.atFrame + bend + 10);
    let audible = player.snapshot().performance.audible[0]!;
    assert.equal(audible.nativeFrame, map.sourceAt(move.atFrame + bend + 10) + step, 'deck now 5 ms ahead');
    assert.equal(audible.liveNudgeMs, 5);
    for (let i = 2; i <= 10; i++) {
      const r = player.perform({kind: 'live-nudge', side: 'a', steps: 1});
      assert.equal(r.status, 'prepared', r.reason);
      context.to(r.move!.spliceEndFrame + 1);
    }
    assert.equal(player.liveNudgeFrames('a'), limit);
    assert.match(player.perform({kind: 'live-nudge', side: 'a', steps: 1}).reason, /50 ms limit/);
    assert.equal(store.get(sha), undefined, 'never persisted in the cue store');
    const reset = player.perform({kind: 'live-nudge-reset', side: 'a'});
    assert.equal(reset.status, 'prepared', reset.reason);
    const resetBend = liveBendFrames(-limit);
    assert.ok(limit / resetBend <= 0.02);
    assert.equal(reset.move!.offsetFrames, -limit);
    context.to(reset.move!.spliceEndFrame + 1);
    audible = player.snapshot().performance.audible[0]!;
    assert.equal(audible.liveNudgeMs, 0);
    assert.equal(audible.nativeFrame, map.sourceAt(player.clock.currentFrame), 'back on the original line');
    assert.match(player.perform({kind: 'live-nudge-reset', side: 'a'}).reason, /no live nudge/);
    assert.match(player.perform({kind: 'cancel', side: 'a'}).reason, /No prepared/);
    player.stop();
    assert.equal(player.liveNudgeFrames('a'), 0);
  } finally { await set.cleanup(); }
});

test('native fault rollback: a failed loop or cue trigger leaves the old node playing unchanged', async () => {
  const {set, context, player} = await playing();
  try {
    assert.equal(player.perform({kind: 'cue-set', side: 'a', slot: 0, snap: 'beat'}).status, 'applied');
    context.advance(2); player.snapshot();
    const old = playingNode(context);
    const before = {connections: [...old.connections], stops: [...old.stops], end: player.snapshot().voices[0]!.endFrame, sources: context.sources.length};
    for (const action of [{kind: 'loop', side: 'a', beats: 2, quantize: 'beat'}, {kind: 'roll', side: 'a', division: 8},
      {kind: 'cue-trigger', side: 'a', slot: 0, quantize: 'beat'}] as PerformAction[]) {
      context.failNextStart = true;
      const result = player.perform(action);
      assert.equal(result.status, 'refused', action.kind);
      assert.match(result.reason, /injected start\(\) failure.*keeps playing unchanged/);
      context.failNextStart = false;
      assert.deepEqual(old.stops, before.stops, `${action.kind}: no stop left on the old node`);
      assert.deepEqual(old.connections, before.connections, `${action.kind}: old node routed as before`);
      for (const created of context.sources.slice(before.sources)) assert.equal(created.connections.length, 0, 'failed nodes disconnected');
      assert.equal(player.snapshot().voices[0]!.endFrame, before.end);
      assert.equal(player.snapshot().performance.prepared.length, 0);
      assert.equal(player.snapshot().performance.requested?.status, 'refused');
    }
    assert.equal(player.perform({kind: 'loop', side: 'a', beats: 2, quantize: 'beat'}).status, 'prepared', 'state unchanged: the next loop works');
    player.stop();
  } finally { await set.cleanup(); }
});

test('during an audible handover cue triggers, loops, rolls and live nudges are refused on both decks; cue set is allowed', async () => {
  const set = await buildSyntheticSet();
  try {
    const loaded = await loadSet(set), context = new SetContext();
    const player = new SmallPlayer(context.audio, loaded, null, runtime);
    player.setHotCueStore(new HotCueStore({endpoint: null, storage: new MemoryStorage()}));
    const dj = new DeterministicDj(player, loaded, 'explore', {handoff: 'mix'});
    const ids = SYNTHETIC_SET.map(s => set.idFor(s.id)), rev = () => dj.snapshot().control.revision;
    await dj.request(req({type: 'queueTrack', trackId: ids[2]}, rev()));
    await dj.request(req({type: 'queueTrack', trackId: ids[0]}, rev()));
    await dj.request(req({type: 'transport', action: 'play'}, rev()));
    context.advance(0.5); dj.snapshot();
    const cueSet = await dj.request(req({type: 'perform', action: {kind: 'cue-set', side: 'a', slot: 0, snap: 'beat'}}, rev()));
    assert.equal(cueSet.execution.status, 'applied', cueSet.execution.reason);
    const next = await dj.request(req({type: 'nextSong'}, rev()));
    assert.equal(next.execution.status, 'scheduled', next.execution.reason);
    const effect = dj.snapshot().player.mix!.earliestEffect!.frame, transitionAt = dj.snapshot().player.transitionAt!.frame;
    context.to(effect + 32);
    for (const side of ['a', 'b'] as const) {
      for (const action of [{kind: 'cue-trigger', side, slot: 0, quantize: 'beat'}, {kind: 'loop', side, beats: 1, quantize: 'beat'},
        {kind: 'roll', side, division: 2}, {kind: 'release', side}, {kind: 'live-nudge', side, steps: 1}, {kind: 'live-nudge-reset', side}] as PerformAction[]) {
        const refused = await dj.request(req({type: 'perform', action}, rev()));
        assert.equal(refused.execution.status, 'blocked', `${side} ${action.kind}`);
        assert.match(refused.execution.reason, /handover is audible/);
      }
    }
    const setDuring = await dj.request(req({type: 'perform', action: {kind: 'cue-set', side: 'a', slot: 1, snap: 'none'}}, rev()));
    assert.equal(setDuring.execution.status, 'applied', setDuring.execution.reason);
    assert.equal(dj.snapshot().pending?.commandId, next.receipt.commandId, 'the handover was not disturbed');
    assert.equal(dj.snapshot().player.transitionAt!.frame, transitionAt);
    await dj.dispose();
  } finally { await set.cleanup(); }
});

test('a loop while a handover is scheduled (not audible) cancels and re-plans it after the loop exit', async () => {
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
    const looped = await dj.request(req({type: 'perform', action: {kind: 'loop', side: 'a', beats: 1, quantize: 'beat'}}, rev()));
    assert.equal(looped.execution.status, 'applied', looped.execution.reason);
    assert.match(looped.execution.reason, /re-planned/);
    const snap = dj.snapshot();
    const loop = snap.player.performance.prepared.find(m => m.kind === 'loop')!;
    assert.ok(loop, 'loop prepared');
    assert.equal(snap.pending?.commandId, next.receipt.commandId, 'the same Next owns the re-planned handover');
    assert.ok(snap.player.mix!.earliestEffect!.frame >= loop.exitFrame! + SPLICE, 'the handover starts after the loop exit splice');
    // Automation may not loop.
    const auto = await dj.request({...req({type: 'perform', action: {kind: 'loop', side: 'a', beats: 1, quantize: 'beat'}}, rev()), source: 'automation'} as ControlRequest);
    assert.equal(auto.receipt.status, 'rejected');
    await dj.dispose();
  } finally { await set.cleanup(); }
});

test('perform control parsing: increment 2b actions are strict and manual only', () => {
  const ok: unknown[] = [{kind: 'cue-set', side: 'a', slot: 0, snap: 'beat'}, {kind: 'cue-set', side: 'b', slot: 7, snap: 'none'},
    {kind: 'cue-trigger', side: 'a', slot: 3, quantize: 'off'}, {kind: 'cue-clear', side: 'b', slot: 2},
    {kind: 'loop', side: 'a', beats: 0.5, quantize: 'bar'}, {kind: 'loop', side: 'b', beats: 4, quantize: 'off'},
    {kind: 'roll', side: 'a', division: 8}, {kind: 'release', side: 'b'}, {kind: 'live-nudge', side: 'a', steps: -1},
    {kind: 'live-nudge-reset', side: 'b'}];
  for (const action of ok) assert.equal(validPerformAction(action), true, JSON.stringify(action));
  const bad: unknown[] = [{kind: 'cue-set', side: 'a', slot: 8, snap: 'beat'}, {kind: 'cue-set', side: 'a', slot: 1.5, snap: 'beat'},
    {kind: 'cue-set', side: 'a', slot: 0, snap: 'phrase'}, {kind: 'cue-set', side: 'a', slot: 0}, {kind: 'cue-trigger', side: 'a', slot: -1, quantize: 'beat'},
    {kind: 'cue-trigger', side: 'a', slot: 0, quantize: 'none'}, {kind: 'cue-clear', side: 'c', slot: 0}, {kind: 'cue-clear', side: 'a', slot: 0, snap: 'beat'},
    {kind: 'loop', side: 'a', beats: 3, quantize: 'beat'}, {kind: 'loop', side: 'a', beats: 8, quantize: 'beat'}, {kind: 'loop', side: 'a', beats: 1},
    {kind: 'roll', side: 'a', division: 16}, {kind: 'roll', side: 'a', division: 4, quantize: 'beat'}, {kind: 'release', side: 'a', slot: 0},
    {kind: 'live-nudge', side: 'a', steps: 2}, {kind: 'live-nudge', side: 'a'}, {kind: 'live-nudge-reset', side: 'a', steps: 1}];
  for (const action of bad) assert.equal(validPerformAction(action), false, JSON.stringify(action));
  const contract = new ControlContract({tracks: [{id: 't', available: true}], genres: []}, 0);
  const request = (source: 'manual' | 'automation', action: unknown, id: string): ControlRequest =>
    ({schemaVersion: CONTROL_VERSION, commandId: id, expectedRevision: contract.snapshot().revision, source, type: 'perform', action}) as ControlRequest;
  for (const [i, action] of ok.entries()) {
    assert.equal(contract.accept(request('manual', action, `m${i}`)).status, 'accepted');
    const auto = contract.accept(request('automation', action, `a${i}`));
    assert.equal(auto.status === 'rejected' && auto.code, 'manual-only');
  }
  assert.equal((contract.accept(request('manual', bad[0], 'x')) as {code?: string}).code, 'invalid-request');
});

test('loop passage renderer: exact native repetitions, no drift on fractional periods, equal-power seams', () => {
  const src = Float32Array.from({length: 4000}, (_, i) => Math.sin(i * 0.01) + 0.001 * i);
  const spec = {startNative: 500, periodFrames: 333.4, frames: 2500, seamFrames: 40};
  assert.equal(loopPassageProblem(spec, src.length), null);
  const [out] = renderLoopPassage([src], spec);
  for (let j = 0; loopRepStart(j, spec.periodFrames) < spec.frames; j++) {
    const r0 = loopRepStart(j, spec.periodFrames), len = loopRepStart(j + 1, spec.periodFrames) - r0;
    assert.ok(Math.abs(r0 - j * spec.periodFrames) <= 0.5, 'no drift');
    for (let k = 0; k < len - spec.seamFrames && r0 + k < spec.frames; k++) assert.equal(out![r0 + k], src[500 + k]);
    for (let q = 0; q < spec.seamFrames && r0 + len - spec.seamFrames + q < spec.frames; q++) {
      const u = (q / spec.seamFrames) * Math.PI / 2, k = len - spec.seamFrames + q;
      assert.ok(Math.abs(out![r0 + k]! - (Math.cos(u) * src[500 + k]! + Math.sin(u) * src[500 - spec.seamFrames + q]!)) < 1e-6);
    }
  }
  assert.equal(loopAudibleNative(0, spec), 500);
  assert.equal(loopAudibleNative(loopRepStart(3, spec.periodFrames) + 7, spec), 507);
  assert.match(loopPassageProblem({...spec, startNative: 10}, src.length)!, /beginning/);
  assert.match(loopPassageProblem({...spec, periodFrames: 70}, src.length)!, /too short/);
  assert.match(loopPassageProblem({...spec, startNative: 3800}, src.length)!, /past the end/);
  assert.throws(() => renderLoopPassage([src], {...spec, frames: 0}), /whole frames/);
});
