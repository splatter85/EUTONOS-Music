/**
 * S22 increment 3b: the effect rack and true-peak limiter wired into the set player, against the Web Audio call
 * recorder. These tests check graph topology, scheduling calls and state only; they render no audio (the Chromium check
 * scripts/rack-browser-check.ts renders) and prove no listening.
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
import {SmallPlayer, type PerformResult} from '../src/player.js';
import {renderFiniteLoop, renderTimePitch} from '../src/time-pitch.js';
import type {LimiterLoad, LimiterLoader} from '../web/fx-rack.js';
import {DEFAULT_INTENT_POLICY, IntentGate} from '../web/perform-intents.js';
import {ContextDouble, NodeDouble, ParameterDouble} from './audio-double.js';
import {buildSyntheticSet, decodePcm16, SYNTHETIC_SET} from './helpers/synthetic-set.js';

const RATE = 16000;
const LATENCY = 24; // limiterLatencyFrames(16000) = max(12, round(1.5 ms * 16000))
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
/** Records every node it creates so the whole player graph can be checked for fan-in. */
class RackContext extends ContextDouble {
  readonly extra: NodeDouble[] = [];
  constructor() { super(RATE); }
  createBiquadFilter(): BiquadFilterNode { const n = new FilterDouble(this.audio); this.extra.push(n); return n as unknown as BiquadFilterNode; }
  createConvolver(): ConvolverNode { const n = new ConvolverDouble(this.audio); this.extra.push(n); return n as unknown as ConvolverNode; }
  createBuffer(count: number, frames: number, rate: number): AudioBuffer {
    return audioBuffer(rate, Array.from({length: count}, () => new Float32Array(frames)));
  }
  override async decodeAudioData(input: ArrayBuffer): Promise<AudioBuffer> {
    const pcm = decodePcm16(new Uint8Array(input));
    return audioBuffer(this.sampleRate, pcm.channels);
  }
  to(frame: number): void { this.advance(Math.max(0, frame / RATE - this.currentTime)); }
  /** Every node in the graph (sources, gains, delays, filters, convolvers, stream taps, plus the given extras). */
  all(more: NodeDouble[] = []): NodeDouble[] {
    return [...this.sources, ...this.gains, ...this.delays, ...this.streamTaps, ...this.extra, ...more];
  }
}
/** Highest number of connections arriving at any one node input. */
function maxFanIn(nodes: NodeDouble[]): {max: number; counts: Map<unknown, number>} {
  const counts = new Map<unknown, number>();
  for (const node of nodes) for (const target of node.connections) counts.set(target, (counts.get(target) ?? 0) + 1);
  return {max: Math.max(0, ...counts.values()), counts};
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
  ({schemaVersion: CONTROL_VERSION, commandId: `rack-${++n}`, expectedRevision: revision, source: 'manual', ...body}) as ControlRequest;

/** A fake limiter worklet: a plain node with a fixed latency, and a hook to inject a runtime failure. */
function fakeLimiter(context: RackContext, mode: 'ready' | 'failed' = 'ready') {
  const node = new NodeDouble(context.audio);
  let fail: ((reason: string) => void) | null = null;
  const loader: LimiterLoader = async () => mode === 'failed'
    ? {status: 'failed', reason: 'AudioWorklet is unavailable.'} satisfies LimiterLoad
    : {status: 'ready', node: node as unknown as AudioNode, latencyFrames: LATENCY, onFailure: listener => { fail = listener; }};
  return {node, loader, fail: (reason: string) => { assert.ok(fail, 'the rack listens for runtime failure'); fail(reason); }};
}

async function setPlayer(mode: 'ready' | 'failed' = 'ready') {
  const set = await buildSyntheticSet();
  const loaded = await loadSet(set), context = new RackContext();
  const limiter = fakeLimiter(context, mode);
  const player = new SmallPlayer(context.audio, loaded, null, runtime, undefined, null, {loadLimiter: limiter.loader});
  const ids = SYNTHETIC_SET.map(s => set.idFor(s.id));
  return {set, loaded, context, player, ids, limiter};
}
/** Two decks audible: the DJ Next handover has started (as in tests/perform.test.ts). */
async function twoDecks(mode: 'ready' | 'failed' = 'ready') {
  const base = await setPlayer(mode);
  const {player, context, ids, loaded} = base;
  const dj = new DeterministicDj(player, loaded, 'explore', {handoff: 'mix'});
  const rev = () => dj.snapshot().control.revision;
  await dj.request(req({type: 'queueTrack', trackId: ids[2]}, rev()));
  await dj.request(req({type: 'queueTrack', trackId: ids[0]}, rev()));
  await dj.request(req({type: 'transport', action: 'play'}, rev()));
  context.advance(0.5); dj.snapshot();
  const next = await dj.request(req({type: 'nextSong'}, rev()));
  assert.equal(next.execution.status, 'scheduled', next.execution.reason);
  // Deck B enters at the transition frame; one limiter delay later both decks reach the output.
  context.to(dj.snapshot().player.transitionAt!.frame + LATENCY + 32);
  return {...base, dj, rev, next};
}
async function oneDeck(mode: 'ready' | 'failed' = 'ready') {
  const base = await setPlayer(mode);
  await base.player.playAsset(base.ids[2]!);
  base.context.advance(0.5);
  base.player.snapshot();
  return base;
}
const prepared = (r: PerformResult) => { assert.equal(r.status, 'prepared', r.reason); assert.ok(r.fx); return r.fx; };
const refused = (r: PerformResult, prefix: string) => { assert.equal(r.status, 'refused', r.reason); assert.ok(r.reason.startsWith(prefix + ':'), r.reason); };
const echo = (side: 'a' | 'b' = 'a'): PerformAction => ({kind: 'echo-throw', side, beats: 2, delay: 0.75, quantize: 'beat'});

test('perform parsing: the rack kinds are additive, strictly keyed, and fx-off/fx-on carry no side', () => {
  const ok: PerformAction[] = [
    {kind: 'echo-throw', side: 'a', beats: 1, delay: 0.25, quantize: 'beat'},
    {kind: 'echo-throw', side: 'b', beats: 8, delay: 1, quantize: 'bar'},
    {kind: 'reverb-throw', side: 'a', beats: 4, quantize: 'bar'},
    {kind: 'riser', side: 'b', bars: 2}, {kind: 'riser', side: 'a', bars: 8},
    {kind: 'impact', side: 'a', quantize: 'beat'}, {kind: 'fx-off'}, {kind: 'fx-on'},
    // Earlier kinds are unchanged.
    {kind: 'jump', side: 'a', beats: 4, quantize: 'bar'}, {kind: 'nudge', side: 'b', steps: 1},
  ];
  for (const action of ok) assert.equal(validPerformAction(action), true, JSON.stringify(action));
  const bad: unknown[] = [
    {kind: 'echo-throw', side: 'a', beats: 3, delay: 0.75, quantize: 'beat'},
    {kind: 'echo-throw', side: 'a', beats: 2, delay: 0.6, quantize: 'beat'},
    {kind: 'echo-throw', side: 'a', beats: 2, delay: 0.75, quantize: 'off'},
    {kind: 'echo-throw', side: 'a', beats: 2, delay: 0.75, quantize: 'beat', feedback: 0.9},
    {kind: 'echo-throw', side: 'c', beats: 2, delay: 0.75, quantize: 'beat'},
    {kind: 'reverb-throw', side: 'a', beats: 2, quantize: 'beat', delay: 0.5},
    {kind: 'riser', side: 'a', bars: 3}, {kind: 'riser', side: 'a', bars: 4, quantize: 'bar'},
    {kind: 'impact', side: 'a'}, {kind: 'impact', side: 'a', quantize: 'off'},
    {kind: 'fx-off', side: 'a'}, {kind: 'fx-on', side: 'b'}, {kind: 'fx-toggle'},
  ];
  for (const action of bad) assert.equal(validPerformAction(action), false, JSON.stringify(action));
  // Manual only: the contract rejects automation for every rack kind.
  const contract = new ControlContract({tracks: [], genres: []}, 1);
  for (const action of ok.slice(0, 8)) {
    const receipt = contract.accept({...req({type: 'perform', action}, contract.snapshot().revision), source: 'automation'} as ControlRequest);
    assert.equal(receipt.status, 'rejected', JSON.stringify(action));
    if (receipt.status === 'rejected') assert.equal(receipt.code, 'manual-only');
    // The same action from the person is accepted by the contract.
    assert.equal(contract.accept(req({type: 'perform', action}, contract.snapshot().revision)).status, 'accepted', JSON.stringify(action));
  }
});

test('the phone allowlist carries only fx-off (increment 4) and the relay carries no rack command', async () => {
  for (const file of ['web/phone-protocol.ts', 'scripts/phone-relay.ts']) {
    const text = await readFile(join(process.cwd(), file), 'utf8');
    for (const kind of ['echo-throw', 'reverb-throw', 'riser', 'impact', 'fx-on']) assert.ok(!text.includes(`'${kind}'`), `${file} ${kind}`);
    // S22 increment 4: the one phone performance command is fx-off, in the protocol allowlist only.
    assert.equal(text.includes(`'fx-off'`), file === 'web/phone-protocol.ts', `${file} fx-off`);
  }
});

test('fan-in: no node input in the whole set-player graph receives more than two connections, with both decks and every effect', async () => {
  const {set, context, player, dj, limiter} = await twoDecks();
  try {
    const snap = player.snapshot();
    assert.equal(snap.performance.rack?.status, 'active');
    assert.equal(snap.performance.audible.length, 2, 'both decks audible');
    // Fire everything the rack can schedule on both decks.
    const results = [
      player.perform(echo('a')), player.perform({kind: 'reverb-throw', side: 'a', beats: 2, quantize: 'beat'}), player.perform(echo('b')) /* refused busy: one echo lane */,
      player.perform({kind: 'riser', side: 'b', bars: 2}), player.perform({kind: 'impact', side: 'b', quantize: 'beat'}),
    ];
    refused(results.splice(2, 1)[0]!, 'busy');
    for (const r of results) prepared(r);
    context.advance(0.3); player.snapshot();
    const {max, counts} = maxFanIn(context.all([limiter.node]));
    assert.ok(max <= 2, `max fan-in ${max}`);
    // The limiter has exactly one input (the rack input) and the output exactly one (rack.output).
    assert.equal(counts.get(limiter.node), 1);
    await dj.dispose();
  } finally { await set.cleanup(); }
});

test('an echo throw is quantized on the audio clock with at least 100 ms lead and leases its slot from the DJ', async () => {
  const {set, context, player} = await oneDeck();
  try {
    const now = player.clock.currentFrame, map = player.transport('a')!;
    const fx = prepared(player.perform(echo('a')));
    assert.equal(fx.owner, 'you');
    assert.equal(fx.slot, 'echo');
    assert.ok(fx.atFrame >= now + Math.ceil(0.1 * RATE), 'at least 100 ms ahead');
    assert.equal(fx.atFrame, map.nextQuantum(now, 'beat'), 'on the next beat line');
    assert.equal(fx.delayBeats, 0.75);
    // The delay line was scheduled to 3/4 of the deck's beat at the fire frame.
    const beat = Math.floor(map.beatIndexAt(map.sourceAt(fx.atFrame)));
    const beatFrames = map.nativeAtBeat(beat + 1) - map.nativeAtBeat(beat);
    assert.ok(Math.abs(fx.bpm - 60 * RATE / beatFrames) < 1e-9);
    const delayTimes = context.delays.flatMap(d => d.delayTime.calls).filter(c => c.kind === 'set').map(c => (c as {value: number}).value);
    assert.ok(delayTimes.some(v => Math.abs(v - 0.75 * 60 / fx.bpm) < 1 / RATE), `delay ${delayTimes}`);
    const perf = player.snapshot().performance;
    assert.equal(perf.requested?.status, 'prepared');
    assert.equal(perf.rack!.owners.echo, 'you');
    // The DJ (engine stub) is refused on the leased slot; another free slot is not leased.
    refused(player.engineEffect(echo('a') as never), 'manual-owned');
    // After the throw's end the lease returns and the DJ may use the slot.
    context.to(fx.endFrame + LATENCY + 1);
    const later = player.snapshot().performance.rack!;
    assert.equal(later.owners.echo, 'dj');
    assert.equal(later.audible.length, 0);
    const dj = player.engineEffect(echo('a') as never);
    assert.equal(dj.status, 'prepared', dj.reason);
    assert.equal(dj.fx!.owner, 'dj');
    await player.dispose();
  } finally { await set.cleanup(); }
});

test('refusals propagate with the rack reason: busy, rate cap, fx-off and invalid', async () => {
  const {set, context, player} = await oneDeck();
  try {
    prepared(player.perform(echo('a')));
    refused(player.perform(echo('a')), 'busy');
    prepared(player.perform({kind: 'riser', side: 'a', bars: 2}));
    const riserEnd = player.snapshot().performance.rack!.prepared.find(m => m.kind === 'riser')!.endFrame;
    context.to(riserEnd + LATENCY + 1); player.snapshot();
    // A second riser within the rate window is refused by the rack's cap.
    const again = player.perform({kind: 'riser', side: 'a', bars: 2});
    assert.equal(again.status, 'refused');
    assert.match(again.reason, /^(rate-cap|over-cap|busy):/);
    refused(player.perform(echo('b')), 'invalid');
    assert.equal(player.snapshot().performance.requested?.status, 'refused');
    await player.dispose();
  } finally { await set.cleanup(); }
});

test('FX off silences scheduled effects within 50 ms, refuses new effects and drops leases; FX on restores throwing', async () => {
  const {set, context, player} = await oneDeck();
  try {
    prepared(player.perform(echo('a')));
    prepared(player.perform({kind: 'impact', side: 'a', quantize: 'beat'}));
    const now = player.clock.currentFrame;
    const off = player.perform({kind: 'fx-off'});
    assert.equal(off.status, 'applied', off.reason);
    const silentBy = Number(/by frame (\d+)/.exec(off.reason)![1]);
    assert.ok(silentBy - now <= Math.ceil(0.05 * RATE), `silent within 50 ms (${silentBy - now} frames)`);
    const rack = player.snapshot().performance.rack!;
    assert.equal(rack.fxOff, true);
    assert.deepEqual([rack.prepared.length, rack.audible.length], [0, 0]);
    assert.equal(rack.owners.echo, 'dj');
    refused(player.perform(echo('a')), 'fx-off');
    refused(player.engineEffect({kind: 'impact', side: 'a', quantize: 'beat'}), 'fx-off');
    assert.equal(player.perform({kind: 'fx-on'}).status, 'applied');
    assert.equal(player.snapshot().performance.rack!.fxOff, false);
    context.advance(0.2); player.snapshot();
    prepared(player.perform({kind: 'reverb-throw', side: 'a', beats: 1, quantize: 'beat'}));
    await player.dispose();
  } finally { await set.cleanup(); }
});

test('the snapshot keeps requested, prepared and audible effects distinct and compensates the limiter delay', async () => {
  const {set, context, player} = await oneDeck();
  try {
    let rack = player.snapshot().performance.rack!;
    assert.deepEqual({status: rack.status, limiter: rack.limiter, fxOff: rack.fxOff, ceiling: rack.ceilingDbtp, latency: rack.latencyFrames},
      {status: 'active', limiter: 'active', fxOff: false, ceiling: -1, latency: LATENCY});
    assert.equal(player.outputLatencyFrames, LATENCY);
    const fx = prepared(player.perform({kind: 'impact', side: 'a', quantize: 'beat'}));
    rack = player.snapshot().performance.rack!;
    assert.equal(rack.prepared.length, 1); assert.equal(rack.audible.length, 0);
    // At the graph-clock start the listener has not heard it yet (one limiter delay later).
    context.to(fx.atFrame);
    rack = player.snapshot().performance.rack!;
    assert.equal(rack.prepared.length, 1, 'still prepared at the graph start frame');
    context.to(fx.atFrame + LATENCY);
    rack = player.snapshot().performance.rack!;
    assert.deepEqual([rack.prepared.length, rack.audible.length], [0, 1]);
    // The deck readout is the position that reaches the output now: one limiter delay behind the graph clock.
    const snap = player.snapshot(), map = player.transport('a')!;
    assert.equal(snap.performance.audible[0]!.nativeFrame, map.sourceAt(snap.currentFrame - LATENCY));
    await player.dispose();
  } finally { await set.cleanup(); }
});

test('a worklet that fails to load leaves the dry path exactly as before and every effect refused rack-disabled', async () => {
  const {set, context, player} = await oneDeck('failed');
  try {
    const rack = player.snapshot().performance.rack!;
    assert.equal(rack.status, 'disabled');
    assert.match(rack.disabledReason!, /AudioWorklet is unavailable/);
    assert.equal(rack.latencyFrames, 0);
    assert.equal(player.outputLatencyFrames, 0);
    refused(player.perform(echo('a')), 'rack-disabled');
    refused(player.perform({kind: 'fx-off'}), 'rack-disabled');
    // The dry chain: preMaster -> (rack input -> rack output, no limiter) -> output -> destination; still binary.
    assert.ok(maxFanIn(context.all()).max <= 2);
    const output = context.gains[0]!;
    assert.deepEqual(output.connections, [context.destination]);
    assert.ok(context.gains.some(g => g.connections.includes(output as unknown as AudioNode)), 'something feeds the output');
    await player.dispose();
  } finally { await set.cleanup(); }
});

test('a runtime limiter failure bypasses the rack: the dry path is reconnected and effects are refused', async () => {
  const {set, context, player, limiter} = await oneDeck();
  try {
    prepared(player.perform(echo('a')));
    const rackInput = context.gains.find(g => g.connections.includes(limiter.node as unknown as AudioNode))!;
    assert.ok(rackInput, 'the rack input feeds the limiter');
    limiter.fail('Limiter processor raised processorerror.');
    assert.ok(!rackInput.connections.includes(limiter.node as unknown as AudioNode), 'the limiter is out of the path');
    assert.equal(limiter.node.connections.length, 0);
    // The rack input now feeds the rack output, which still feeds the volume/mute output.
    const rackOutput = rackInput.connections[0] as unknown as NodeDouble;
    assert.ok(rackOutput.connections.includes(context.gains[0] as unknown as AudioNode));
    const rack = player.snapshot().performance.rack!;
    assert.equal(rack.status, 'disabled');
    assert.equal(rack.latencyFrames, 0);
    refused(player.perform(echo('a')), 'rack-disabled');
    assert.ok(maxFanIn(context.all([limiter.node])).max <= 2);
    await player.dispose();
  } finally { await set.cleanup(); }
});

test('effects stay available during an audible handover and do not disturb it; playhead moves stay refused', async () => {
  const {set, player, dj, rev, next} = await twoDecks();
  try {
    const transitionAt = dj.snapshot().player.transitionAt!.frame;
    const thrown = await dj.request(req({type: 'perform', action: {kind: 'impact', side: 'b', quantize: 'beat'}}, rev()));
    assert.equal(thrown.execution.status, 'applied', thrown.execution.reason);
    assert.equal(dj.snapshot().player.performance.requested?.status, 'prepared');
    const jump = await dj.request(req({type: 'perform', action: {kind: 'jump', side: 'a', beats: 4, quantize: 'beat'}}, rev()));
    assert.equal(jump.execution.status, 'blocked');
    assert.equal(dj.snapshot().pending?.commandId, next.receipt.commandId, 'the handover was not disturbed');
    assert.equal(dj.snapshot().player.transitionAt!.frame, transitionAt);
    const off = await dj.request(req({type: 'perform', action: {kind: 'fx-off'}}, rev()));
    assert.equal(off.execution.status, 'applied', off.execution.reason);
    assert.equal(player.snapshot().performance.rack!.fxOff, true);
    await dj.dispose();
  } finally { await set.cleanup(); }
});

test('a deck with no song refuses an effect as invalid', async () => {
  const {set, player} = await setPlayer();
  try {
    // No song yet: the deck has nothing to sync to.
    await new Promise(resolve => setTimeout(resolve, 0));
    refused(player.perform(echo('a')), 'invalid');
    await player.dispose();
  } finally { await set.cleanup(); }
});

// ---------------------------------------------------------------------------------------------------------------------
// S22 increment 4: withdrawing a DJ effect before it is heard, and the DJ-side engine intent entry (nothing automatic).
// ---------------------------------------------------------------------------------------------------------------------

test('increment 4: a DJ effect can be withdrawn before it starts; nothing is left scheduled and the slot is free again', async () => {
  const {set, context, player} = await oneDeck();
  try {
    const sourcesBefore = context.sources.length;
    const fx = prepared(player.engineEffect({kind: 'impact', side: 'a', quantize: 'bar'}));
    assert.equal(fx.owner, 'dj');
    const shot = context.sources[sourcesBefore] as unknown as {starts: {when: number}[]; stops: number[]};
    assert.ok(shot && shot.starts.length === 1, 'the impact one-shot was scheduled');
    const done = player.cancelEngineEffect('impact');
    assert.equal(done.status, 'cancelled', done.reason);
    // Stopped before its start time: it never plays.
    assert.equal(shot.stops.length, 1);
    assert.ok(shot.stops[0]! <= shot.starts[0]!.when);
    const rack = player.snapshot().performance.rack!;
    assert.deepEqual([rack.prepared.length, rack.audible.length], [0, 0]);
    assert.equal(rack.busyUntil.impact, undefined, 'the bus is free again');
    // A second withdrawal has nothing to withdraw.
    refused(player.cancelEngineEffect('impact'), 'invalid');
    // Echo: the send and wet lanes return to what they were (nothing), the slot can be used again at once.
    const echoFx = prepared(player.engineEffect(echo('a') as never));
    assert.equal(player.cancelEngineEffect('echo').status, 'cancelled');
    assert.equal(player.snapshot().performance.rack!.busyUntil.echo, undefined);
    prepared(player.engineEffect(echo('a') as never));
    // Once the effect has started it plays out (refused).
    const later = player.snapshot().performance.rack!.prepared.find(m => m.slot === 'echo')!;
    assert.ok(later.atFrame >= echoFx.atFrame);
    context.to(later.atFrame + 1);
    refused(player.cancelEngineEffect('echo'), 'invalid');
    await player.dispose();
  } finally { await set.cleanup(); }
});

test('increment 4: the DJ cannot withdraw a manual effect, and a manual lease refuses the DJ intent before execution', async () => {
  const {set, player, loaded} = await oneDeck();
  try {
    prepared(player.perform(echo('a')));
    refused(player.cancelEngineEffect('echo'), 'manual-owned');
    assert.equal(player.snapshot().performance.rack!.prepared.length, 1, 'the manual throw stays prepared');
    const dj = new DeterministicDj(player, loaded, 'explore', {handoff: 'mix'});
    const gate = new IntentGate({...DEFAULT_INTENT_POLICY, enabled: true}, 7);
    let executed = 0;
    const context = dj.intentContext();
    assert.equal(context.owners.echo, 'you');
    const entry = gate.request({kind: 'sweeten-echo', side: 'a'}, {...context, grids: {a: 'analysis', b: null}}, () => { executed++; return {status: 'prepared', reason: ''}; });
    assert.equal(entry.outcome, 'refused');
    assert.equal(entry.reason, 'manual-owned');
    assert.equal(executed, 0);
    await dj.dispose();
  } finally { await set.cleanup(); }
});

test('increment 4: the DJ intent entry respects Hold and the master switch, refuses a requested grid, and executes as the DJ owner', async () => {
  const {set, player, loaded, context: audio} = await oneDeck();
  try {
    const dj = new DeterministicDj(player, loaded, 'explore', {handoff: 'mix'});
    const rev = () => dj.snapshot().control.revision;
    // Default policy: master switch off.
    const off = dj.engineIntent(new IntentGate(), {kind: 'impact-on-downbeat', side: 'a'});
    assert.equal(off.reason, 'disabled');
    const gate = new IntentGate({...DEFAULT_INTENT_POLICY, enabled: true}, 11);
    const grid = dj.intentContext().grids.a;
    assert.ok(grid, 'deck A is playing');
    const direct = dj.engineIntent(gate, {kind: 'impact-on-downbeat', side: 'a'});
    if (grid === 'requested') assert.equal(direct.reason, 'no-measured-grid', direct.detail);
    // The real entry with a measured grid in the context executes through engineEffect as the DJ owner.
    const measured = gate.request({kind: 'impact-on-downbeat', side: 'a'}, {...dj.intentContext(), grids: {a: 'analysis', b: null}},
      action => player.engineEffect(action));
    assert.equal(measured.outcome, 'prepared', measured.detail);
    assert.equal(player.snapshot().performance.rack!.prepared[0]!.owner, 'dj');
    assert.deepEqual(measured.action, {kind: 'impact', side: 'a', quantize: 'bar'});
    // Withdraw it through the DJ before it is heard.
    const cancelled = dj.cancelEngineIntent(gate, measured.id);
    assert.equal(cancelled.outcome, 'cancelled', cancelled.detail);
    assert.equal(player.snapshot().performance.rack!.prepared.length, 0);
    // Hold suppresses every intent, whatever the policy.
    const held = await dj.request(req({type: 'hold', enabled: true}, rev()));
    assert.equal(held.receipt.status, 'accepted');
    const blocked = dj.engineIntent(gate, {kind: 'sweeten-reverb', side: 'a'});
    assert.equal(blocked.reason, 'held');
    // Nothing was scheduled by the intent machinery on its own: advancing time adds no effect.
    audio.advance(5); dj.snapshot();
    assert.equal(player.snapshot().performance.rack!.prepared.length + player.snapshot().performance.rack!.audible.length, 0);
    await dj.dispose();
  } finally { await set.cleanup(); }
});
