/**
 * EMF-S22 increment 3a: beat-synced effect rack and master true-peak limiter, in isolation.
 * Not wired into src/player.ts or web/studio.ts yet (increment 3b inserts preMaster -> limiter
 * -> output into the player graph).
 *
 * Graph: source taps -> per-source send lanes -> echo bus (Delay <= 2 s, low-passed feedback
 * loop, feedback <= 0.45) / reverb bus (Convolver with a seeded generated IR <= 4 s) plus seeded
 * one-shots (noise riser, impact) -> rack sum -> trim -3 dB -> preMaster (summed with the dry
 * decks at `input`) -> true-peak limiter (AudioWorklet, -1 dBTP) -> output -> destination.
 * If the worklet cannot load, the rack is disabled and preMaster connects straight to output:
 * the dry path is unchanged. Every action is scheduled on the audio clock at least `leadFrames`
 * ahead (no timers). Caps are enforced and refusals are returned as values, never thrown.
 * Engineering evidence only; listening is NOT TESTED.
 */
import {Lane} from './deck-mixer.js';
import {FX_SOURCE_LIMITS, barFrames, renderImpact, renderNoiseRiser, renderReverbImpulse, type FxBuffer} from './fx-sources.js';
import {dbToLinear, limiterLatencyFrames} from './true-peak-limiter.js';
import {TRUE_PEAK_PROCESSOR, type LimiterMessage} from './true-peak-worklet.js';

export const FX_RACK_LIMITS = Object.freeze({
  version: 'fx-rack@1' as const,
  echoMaxDelaySeconds: 2,
  echoMinDelayFrames: 128,
  echoMaxFeedback: 0.45,
  maxWet: 0.5,
  throwMinBeats: 1, throwMaxBeats: 8,
  maxTailSeconds: 8,
  /** Tail is the time for the feedback to fall 80 dB, capped by maxTailSeconds. */
  tailDecay: 1e-4,
  riserMaxPeakDbfs: FX_SOURCE_LIMITS.riserMaxPeakDbfs,
  riserWindowBars: 8,
  impactMaxPeakDbfs: FX_SOURCE_LIMITS.impactMaxPeakDbfs,
  impactMaxSeconds: FX_SOURCE_LIMITS.impactMaxSeconds,
  reverbMaxSeconds: FX_SOURCE_LIMITS.reverbMaxSeconds,
  trimDb: -3,
  /** FX off closes sends and fades every wet return within this bound (Lane slew is 20 ms). */
  offFadeSeconds: 0.05,
  openRampSeconds: 0.005,
  wetFadeSeconds: 0.05,
  defaultLeadSeconds: 0.1,
  maxSources: 4,
  minBpm: FX_SOURCE_LIMITS.minBpm, maxBpm: FX_SOURCE_LIMITS.maxBpm,
});

export type RackSlot = 'echo' | 'reverb' | 'riser' | 'impact';
export type RackOwner = 'dj' | 'you';
export type RackRefusalReason = 'rack-disabled' | 'fx-off' | 'manual-owned' | 'busy' | 'invalid' | 'too-soon' |
  'over-cap' | 'rate-cap' | 'unknown-source' | 'native-failure';
export interface RackRefusal { readonly status: 'refused'; readonly reason: RackRefusalReason; readonly detail: string; }
export interface RackPrepared {
  readonly status: 'prepared'; readonly slot: RackSlot; readonly owner: RackOwner;
  /** Effect becomes audible at atFrame; sends are closed by closeFrame; nothing remains after endFrame. */
  readonly atFrame: number; readonly closeFrame: number; readonly endFrame: number;
  readonly detail?: Readonly<Record<string, number>>;
}
export type RackResult = RackPrepared | RackRefusal;

export interface EchoThrowRequest {
  readonly source: string; readonly owner: RackOwner; readonly atFrame: number;
  /** Send stays open for this many beats (integer 1-8). */
  readonly beats: number;
  readonly bpm: number;
  /** Delay time as a beat fraction (e.g. 0.75 = dotted eighth). */
  readonly delayBeats: number;
  readonly feedback?: number; readonly wet?: number; readonly lowPassHz?: number;
}
export interface ReverbThrowRequest {
  readonly source: string; readonly owner: RackOwner; readonly atFrame: number;
  readonly beats: number; readonly bpm: number; readonly wet?: number;
}
export interface RiserRequest {
  readonly owner: RackOwner; readonly bpm: number; readonly bars: number;
  /** The downbeat the riser ends on. */
  readonly endFrame: number;
  readonly seed: number; readonly peakDbfs?: number;
}
export interface ImpactRequest {
  readonly owner: RackOwner; readonly atFrame: number; readonly seed: number;
  readonly seconds?: number; readonly peakDbfs?: number;
}

export type LimiterLoad =
  | {readonly status: 'ready'; readonly node: AudioNode; readonly latencyFrames: number;
     /** Runtime failure (processor error after load): the rack disables itself and bypasses. */
     onFailure(listener: (reason: string) => void): void}
  | {readonly status: 'failed'; readonly reason: string};
export type LimiterLoader = (context: BaseAudioContext) => Promise<LimiterLoad>;

/** Loads the worklet module relative to this file (same pattern as web/mix-precheck.ts). */
export const loadTruePeakLimiter: LimiterLoader = async context => {
  try {
    const worklet = (context as BaseAudioContext & {audioWorklet?: AudioWorklet}).audioWorklet;
    if (!worklet || typeof AudioWorkletNode === 'undefined') return {status: 'failed', reason: 'AudioWorklet is unavailable.'};
    await worklet.addModule(new URL('./true-peak-worklet.js', import.meta.url));
    const node = new AudioWorkletNode(context, TRUE_PEAK_PROCESSOR, {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2,
      channelCountMode: 'explicit', channelInterpretation: 'speakers', processorOptions: {channels: 2},
    });
    const listeners: ((reason: string) => void)[] = [];
    let failure: string | null = null;
    const fail = (reason: string): void => {
      if (failure !== null) return;
      failure = reason;
      for (const listener of listeners) { try { listener(reason); } catch { /* isolate listeners */ } }
    };
    node.port.onmessage = (event: MessageEvent) => {
      const data = event.data as LimiterMessage | null;
      if (data?.type === 'error') fail(`Limiter processor failed: ${data.reason}`);
    };
    node.addEventListener('processorerror', () => fail('Limiter processor raised processorerror.'));
    return {status: 'ready', node, latencyFrames: limiterLatencyFrames(context.sampleRate),
      onFailure: listener => { if (failure !== null) listener(failure); else listeners.push(listener); }};
  } catch (error) {
    return {status: 'failed', reason: `Limiter worklet did not load: ${error instanceof Error ? error.message : String(error)}`};
  }
};

export interface FxRackOptions {
  readonly loadLimiter?: LimiterLoader;
  /** Minimum scheduling lead on the audio clock (default 100 ms). */
  readonly leadFrames?: number;
  /** Seed for the generated reverb impulse response. */
  readonly reverbSeed?: number;
  readonly reverbSeconds?: number;
}

interface SourceSends { readonly tap: AudioNode; readonly slot: number; readonly echo: Lane; readonly reverb: Lane; readonly nodes: AudioNode[]; }
interface RackGraph {
  readonly sum: GainNode; readonly trim: GainNode;
  readonly echoIn: GainNode; readonly delay: DelayNode; readonly loop: BiquadFilterNode; readonly feedback: GainNode;
  readonly echoWet: Lane; readonly convolver: ConvolverNode; readonly reverbWet: Lane; readonly oneShots: Lane;
  readonly riserIn: GainNode; readonly impactIn: GainNode;
  /** Fixed per-slot leaves of the binary send trees (see `pairTree`). */
  readonly echoLeaves: readonly GainNode[]; readonly reverbLeaves: readonly GainNode[];
  readonly irFrames: number; readonly nodes: AudioNode[];
}

const refuse = (reason: RackRefusalReason, detail: string): RackRefusal => ({status: 'refused', reason, detail});
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const frameNow = (context: BaseAudioContext): number => Math.ceil(context.currentTime * context.sampleRate);
/** One render quantum: a withdrawal must land at least this far before the effect starts. */
const CANCEL_GUARD_FRAMES = 128;
interface ScheduledEffect {
  readonly owner: RackOwner; readonly atFrame: number;
  /** Busy and lease values from before this effect, restored on withdrawal. */
  readonly busyBefore: number | undefined; readonly leaseBefore: number | undefined;
  /** Withdraws exactly what this effect scheduled (lane automation restored, one-shot never started). */
  readonly undo: () => void;
  readonly riserStart?: number;
}
type LaneState = ReturnType<Lane['automaticState']>;
const restoreLane = (lane: Lane, state: LaneState): void => {
  lane.setAutomatic(state ? state.points : null, state?.at ?? 0);
};

/** Frames for the echo tail to decay 80 dB after the send closes, capped at 8 s. */
export function echoTailFrames(delayFrames: number, feedback: number, rate: number): number {
  const repeats = feedback > 0 ? Math.ceil(Math.log(FX_RACK_LIMITS.tailDecay) / Math.log(feedback)) : 1;
  return Math.min(Math.round(FX_RACK_LIMITS.maxTailSeconds * rate), Math.max(1, repeats) * delayFrames);
}
export function beatDelayFrames(bpm: number, delayBeats: number, rate: number): number {
  return Math.round(delayBeats * 60 / bpm * rate);
}

export class FxRack {
  /** preMaster: dry decks connect here. */
  readonly input: GainNode;
  /** After the limiter (or directly after preMaster when disabled). Volume/mute stay downstream. */
  readonly output: GainNode;
  readonly latencyFrames: number;
  readonly leadFrames: number;
  private limiter: AudioNode | null;
  private graph: RackGraph | null = null;
  private disabled: string | null = null;
  private off = false;
  private released = false;
  private readonly sources = new Map<string, SourceSends>();
  private readonly leases = new Map<RackSlot, number>();
  private readonly busy = new Map<RackSlot, number>();
  private readonly riserStarts: {start: number; window: number}[] = [];
  private readonly playing = new Set<AudioBufferSourceNode>();
  /** S22 increment 4: what each slot's latest effect scheduled, so a not-yet-started effect can be withdrawn exactly. */
  private readonly scheduled = new Map<RackSlot, ScheduledEffect>();

  static async create(context: BaseAudioContext, destination: AudioNode, options: FxRackOptions = {}): Promise<FxRack> {
    let load: LimiterLoad;
    try { load = await (options.loadLimiter ?? loadTruePeakLimiter)(context); }
    catch (error) { load = {status: 'failed', reason: message(error)}; }
    return new FxRack(context, destination, load, options);
  }

  private constructor(private readonly context: BaseAudioContext, destination: AudioNode, load: LimiterLoad, options: FxRackOptions) {
    if (destination.context !== context) throw new Error('Rack destination must use the owner context.');
    const rate = context.sampleRate;
    this.leadFrames = options.leadFrames ?? Math.round(FX_RACK_LIMITS.defaultLeadSeconds * rate);
    this.input = context.createGain();
    this.output = context.createGain();
    this.output.connect(destination);
    if (load.status !== 'ready') {
      this.limiter = null; this.latencyFrames = 0; this.disabled = load.reason;
      this.input.connect(this.output);
      return;
    }
    this.limiter = load.node; this.latencyFrames = load.latencyFrames;
    try {
      this.input.connect(load.node); load.node.connect(this.output);
      this.graph = this.buildGraph(options);
    } catch (error) {
      this.bypass(`Rack graph could not be built: ${message(error)}`);
      return;
    }
    load.onFailure(reason => this.bypass(reason));
  }

  /**
   * Chromium sums the connections into one node input in an unspecified order (it varies between
   * contexts), and float addition is not associative: three or more simultaneously non-zero inputs
   * at one junction made identical renders differ by 1-2 float32 ULPs. Every rack junction is
   * therefore a binary tree: no node input ever receives more than two connections, and a + b is
   * exact-commutative. Returns `leaves` single-input gains feeding `target` through that tree.
   */
  private pairTree(own: <T extends AudioNode>(node: T) => T, leaves: number, target: AudioNode): GainNode[] {
    const out = Array.from({length: leaves}, () => own(this.context.createGain()));
    let level: GainNode[] = out;
    while (level.length > 2) {
      const next: GainNode[] = [];
      for (let i = 0; i < level.length; i += 2) {
        const join = own(this.context.createGain());
        level[i]!.connect(join); level[i + 1]?.connect(join);
        next.push(join);
      }
      level = next;
    }
    for (const node of level) node.connect(target);
    return out;
  }

  private buildGraph(options: FxRackOptions): RackGraph {
    const context = this.context, rate = context.sampleRate, nodes: AudioNode[] = [];
    const own = <T extends AudioNode>(node: T): T => { nodes.push(node); return node; };
    const sum = own(context.createGain()), trim = own(context.createGain());
    trim.gain.value = dbToLinear(FX_RACK_LIMITS.trimDb);
    const echoIn = own(context.createGain()), delay = own(context.createDelay(FX_RACK_LIMITS.echoMaxDelaySeconds));
    const loop = own(context.createBiquadFilter()), feedback = own(context.createGain()), echoWetGain = own(context.createGain());
    loop.type = 'lowpass'; loop.frequency.value = Math.min(4500, rate * 0.45); feedback.gain.value = 0;
    // The delay input sums exactly two connections: the send tree and the feedback loop.
    echoIn.connect(delay); delay.connect(loop); loop.connect(feedback); feedback.connect(delay); delay.connect(echoWetGain);
    const ir: FxBuffer = renderReverbImpulse({sampleRate: rate, seed: options.reverbSeed ?? 0x5222,
      seconds: Math.min(options.reverbSeconds ?? 2.5, FX_RACK_LIMITS.reverbMaxSeconds)});
    const buffer = context.createBuffer(2, ir.frames, rate);
    ir.channels.forEach((channel, i) => buffer.copyToChannel(channel as Float32Array<ArrayBuffer>, i));
    const convolver = own(context.createConvolver()), reverbWetGain = own(context.createGain());
    convolver.normalize = true; convolver.buffer = buffer;
    convolver.connect(reverbWetGain);
    const echoLeaves = this.pairTree(own, FX_RACK_LIMITS.maxSources, echoIn);
    const reverbLeaves = this.pairTree(own, FX_RACK_LIMITS.maxSources, convolver);
    // Binary summing tree: (echo + reverb) + (riser + impact) -> sum -> trim.
    const oneShotGain = own(context.createGain()), riserIn = own(context.createGain()), impactIn = own(context.createGain());
    riserIn.connect(oneShotGain); impactIn.connect(oneShotGain);
    const wetSum = own(context.createGain());
    echoWetGain.connect(wetSum); reverbWetGain.connect(wetSum);
    wetSum.connect(sum); oneShotGain.connect(sum);
    sum.connect(trim); trim.connect(this.input);
    return {sum, trim, echoIn, delay, loop, feedback, convolver, irFrames: ir.frames, nodes, riserIn, impactIn, echoLeaves, reverbLeaves,
      echoWet: new Lane(context, echoWetGain.gain, 0), reverbWet: new Lane(context, reverbWetGain.gain, 0),
      oneShots: new Lane(context, oneShotGain.gain, 1)};
  }

  /** Disables the rack and routes preMaster straight to output (the pre-S22 dry path). */
  private bypass(reason: string): void {
    if (this.disabled !== null) return;
    this.disabled = reason;
    try { this.closeEverything(); } catch { /* best effort: the reroute below matters most */ }
    try { this.input.connect(this.output); } catch { /* reported via disabledReason */ }
    try { if (this.limiter) this.input.disconnect(this.limiter); } catch { /* already disconnected */ }
    try { this.limiter?.disconnect(); } catch { /* already disconnected */ }
    try { this.graph?.trim.disconnect(); } catch { /* already disconnected */ }
  }

  get enabled(): boolean { return this.disabled === null && !this.released; }
  get disabledReason(): string | null { return this.disabled; }
  get fxOffActive(): boolean { return this.off; }

  /** Lane semantics: dj by default; a manual one-shot leases its slot until its end frame or handback. */
  owner(slot: RackSlot, frame = frameNow(this.context)): RackOwner {
    const until = this.leases.get(slot);
    return until !== undefined && frame < until ? 'you' : 'dj';
  }
  handBack(slot: RackSlot): void { this.leases.delete(slot); }

  connectSource(id: string, tap: AudioNode): {status: 'connected'} | RackRefusal {
    const gate = this.gate(); if (gate) return gate;
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,32}$/.test(id)) return refuse('invalid', 'Source id must be 1-32 lowercase letters, digits or dashes.');
    if (this.sources.has(id)) return refuse('invalid', 'Source is already connected.');
    if (this.sources.size >= FX_RACK_LIMITS.maxSources) return refuse('over-cap', `At most ${FX_RACK_LIMITS.maxSources} rack sources.`);
    if (!tap || tap.context !== this.context) return refuse('invalid', 'Source tap must use the rack context.');
    const graph = this.graph!, nodes: AudioNode[] = [];
    const used = new Set([...this.sources.values()].map(s => s.slot));
    const slot = graph.echoLeaves.findIndex((_, i) => !used.has(i));
    if (slot < 0) return refuse('over-cap', `At most ${FX_RACK_LIMITS.maxSources} rack sources.`);
    try {
      const echo = this.context.createGain(), reverb = this.context.createGain();
      nodes.push(echo, reverb);
      const sends: SourceSends = {tap, slot, nodes, echo: new Lane(this.context, echo.gain, 0), reverb: new Lane(this.context, reverb.gain, 0)};
      echo.connect(graph.echoLeaves[slot]!); reverb.connect(graph.reverbLeaves[slot]!);
      tap.connect(echo); tap.connect(reverb);
      this.sources.set(id, sends);
      return {status: 'connected'};
    } catch (error) {
      for (const node of nodes) { try { node.disconnect(); } catch { /* not connected */ } }
      return refuse('native-failure', message(error));
    }
  }
  disconnectSource(id: string): void {
    const sends = this.sources.get(id);
    if (!sends) return;
    this.sources.delete(id);
    for (const node of sends.nodes) {
      try { sends.tap.disconnect(node); } catch { /* not connected */ }
      try { node.disconnect(); } catch { /* not connected */ }
    }
  }

  private gate(): RackRefusal | null {
    if (this.released) return refuse('rack-disabled', 'Rack is released.');
    if (this.disabled !== null) return refuse('rack-disabled', this.disabled);
    if (this.off) return refuse('fx-off', 'FX are off.');
    return null;
  }
  private common(slot: RackSlot, owner: unknown, atFrame: number): RackRefusal | null {
    const gate = this.gate(); if (gate) return gate;
    if (owner !== 'dj' && owner !== 'you') return refuse('invalid', 'Owner must be dj or you.');
    if (owner === 'dj' && this.owner(slot) === 'you') return refuse('manual-owned', `The ${slot} slot is leased by a manual action.`);
    if (!Number.isSafeInteger(atFrame)) return refuse('invalid', 'Frames must be safe integers on the audio clock.');
    const earliest = frameNow(this.context) + this.leadFrames;
    if (atFrame < earliest) return refuse('too-soon', `Needs at least ${this.leadFrames} frames of lead (earliest ${earliest}).`);
    return null;
  }
  private bpmRefusal(bpm: number): RackRefusal | null {
    return Number.isFinite(bpm) && bpm >= FX_RACK_LIMITS.minBpm && bpm <= FX_RACK_LIMITS.maxBpm ? null
      : refuse('invalid', `BPM must be ${FX_RACK_LIMITS.minBpm}-${FX_RACK_LIMITS.maxBpm}.`);
  }
  private busyRefusal(slot: RackSlot, atFrame: number): RackRefusal | null {
    const end = this.busy.get(slot);
    return end !== undefined && atFrame < end ? refuse('busy', `The ${slot} bus is in use until frame ${end}.`) : null;
  }
  private lease(slot: RackSlot, owner: RackOwner, endFrame: number): void {
    if (owner === 'you') this.leases.set(slot, endFrame);
  }
  private sendPoints(closeRel: number): {frame: number; value: number}[] {
    const ramp = Math.max(1, Math.round(FX_RACK_LIMITS.openRampSeconds * this.context.sampleRate));
    return [{frame: 0, value: 0}, {frame: ramp, value: 1}, {frame: closeRel - ramp, value: 1}, {frame: closeRel, value: 0}];
  }
  private wetPoints(wet: number, endRel: number): {frame: number; value: number}[] {
    const rate = this.context.sampleRate, ramp = Math.max(1, Math.round(FX_RACK_LIMITS.openRampSeconds * rate));
    const fade = Math.min(Math.round(FX_RACK_LIMITS.wetFadeSeconds * rate), Math.floor(endRel / 2));
    return [{frame: 0, value: 0}, {frame: ramp, value: wet}, {frame: endRel - fade, value: wet}, {frame: endRel, value: 0}];
  }
  private throwBeats(beats: number): RackRefusal | null {
    return Number.isSafeInteger(beats) && beats >= FX_RACK_LIMITS.throwMinBeats && beats <= FX_RACK_LIMITS.throwMaxBeats ? null
      : refuse('over-cap', 'Throws last 1 to 8 whole beats.');
  }

  echoThrow(request: EchoThrowRequest): RackResult {
    try {
      const r = request, first = this.common('echo', r?.owner, r?.atFrame) ?? this.bpmRefusal(r.bpm) ?? this.throwBeats(r.beats);
      if (first) return first;
      const rate = this.context.sampleRate, feedback = r.feedback ?? 0.35, wet = r.wet ?? 0.35;
      const lowPassHz = r.lowPassHz ?? Math.min(4500, rate * 0.45);
      if (!Number.isFinite(feedback) || feedback < 0 || feedback > FX_RACK_LIMITS.echoMaxFeedback) return refuse('over-cap', 'Echo feedback must be 0 through 0.45.');
      if (!Number.isFinite(wet) || wet < 0 || wet > FX_RACK_LIMITS.maxWet) return refuse('over-cap', 'Wet must be 0 through 0.5.');
      if (!Number.isFinite(lowPassHz) || lowPassHz < 100 || lowPassHz > rate * 0.45) return refuse('invalid', 'Echo loop low-pass is outside 100 Hz to 0.45 x sample rate.');
      if (!Number.isFinite(r.delayBeats) || r.delayBeats <= 0) return refuse('invalid', 'Delay must be a positive beat fraction.');
      const delayFrames = beatDelayFrames(r.bpm, r.delayBeats, rate);
      if (delayFrames < FX_RACK_LIMITS.echoMinDelayFrames || delayFrames > FX_RACK_LIMITS.echoMaxDelaySeconds * rate) {
        return refuse('over-cap', 'Echo delay must be 128 frames through 2 seconds at this BPM.');
      }
      const sends = this.sources.get(r.source);
      if (!sends) return refuse('unknown-source', 'Source is not connected to the rack.');
      const busy = this.busyRefusal('echo', r.atFrame); if (busy) return busy;
      const closeRel = Math.round(r.beats * 60 / r.bpm * rate), tail = echoTailFrames(delayFrames, feedback, rate);
      const endRel = closeRel + tail, graph = this.graph!, at = r.atFrame / rate;
      const touched: Lane[] = [];
      const laneBefore: [Lane, LaneState][] = [[sends.echo, sends.echo.automaticState()], [graph.echoWet, graph.echoWet.automaticState()]];
      const busyBefore = this.busy.get('echo'), leaseBefore = this.leases.get('echo');
      try {
        graph.delay.delayTime.setValueAtTime(delayFrames / rate, at);
        graph.loop.frequency.setValueAtTime(lowPassHz, at);
        graph.feedback.gain.setValueAtTime(feedback, at);
        // The wet return is silent by endFrame, so zeroing feedback there is inaudible.
        graph.feedback.gain.setValueAtTime(0, (r.atFrame + endRel) / rate);
        touched.push(sends.echo); sends.echo.setAutomatic(this.sendPoints(closeRel), r.atFrame);
        touched.push(graph.echoWet); graph.echoWet.setAutomatic(this.wetPoints(wet, endRel), r.atFrame);
      } catch (error) {
        for (const param of [graph.delay.delayTime, graph.loop.frequency, graph.feedback.gain]) {
          try { param.cancelScheduledValues(at); } catch { /* preserve the first failure */ }
        }
        for (const lane of touched) { try { lane.setAutomatic(null); } catch { /* preserve the first failure */ } }
        return refuse('native-failure', message(error));
      }
      const endFrame = r.atFrame + endRel;
      this.busy.set('echo', endFrame); this.lease('echo', r.owner, endFrame);
      this.scheduled.set('echo', {owner: r.owner, atFrame: r.atFrame, busyBefore, leaseBefore, undo: () => {
        for (const param of [graph.delay.delayTime, graph.loop.frequency, graph.feedback.gain]) param.cancelScheduledValues(at);
        // The send and wet return were closed before `at`, so the loop is silent; keep its feedback at rest.
        graph.feedback.gain.setValueAtTime(0, at);
        for (const [lane, state] of laneBefore) restoreLane(lane, state);
      }});
      return {status: 'prepared', slot: 'echo', owner: r.owner, atFrame: r.atFrame, closeFrame: r.atFrame + closeRel, endFrame,
        detail: {delayFrames, tailFrames: tail, feedback, wet}};
    } catch (error) { return refuse('native-failure', message(error)); }
  }

  reverbThrow(request: ReverbThrowRequest): RackResult {
    try {
      const r = request, first = this.common('reverb', r?.owner, r?.atFrame) ?? this.bpmRefusal(r.bpm) ?? this.throwBeats(r.beats);
      if (first) return first;
      const rate = this.context.sampleRate, wet = r.wet ?? 0.3;
      if (!Number.isFinite(wet) || wet < 0 || wet > FX_RACK_LIMITS.maxWet) return refuse('over-cap', 'Wet must be 0 through 0.5.');
      const sends = this.sources.get(r.source);
      if (!sends) return refuse('unknown-source', 'Source is not connected to the rack.');
      const busy = this.busyRefusal('reverb', r.atFrame); if (busy) return busy;
      const graph = this.graph!, closeRel = Math.round(r.beats * 60 / r.bpm * rate);
      const endRel = closeRel + Math.min(graph.irFrames, Math.round(FX_RACK_LIMITS.maxTailSeconds * rate));
      const touched: Lane[] = [];
      const laneBefore: [Lane, LaneState][] = [[sends.reverb, sends.reverb.automaticState()], [graph.reverbWet, graph.reverbWet.automaticState()]];
      const busyBefore = this.busy.get('reverb'), leaseBefore = this.leases.get('reverb');
      try {
        touched.push(sends.reverb); sends.reverb.setAutomatic(this.sendPoints(closeRel), r.atFrame);
        touched.push(graph.reverbWet); graph.reverbWet.setAutomatic(this.wetPoints(wet, endRel), r.atFrame);
      } catch (error) {
        for (const lane of touched) { try { lane.setAutomatic(null); } catch { /* preserve the first failure */ } }
        return refuse('native-failure', message(error));
      }
      const endFrame = r.atFrame + endRel;
      this.busy.set('reverb', endFrame); this.lease('reverb', r.owner, endFrame);
      this.scheduled.set('reverb', {owner: r.owner, atFrame: r.atFrame, busyBefore, leaseBefore, undo: () => {
        for (const [lane, state] of laneBefore) restoreLane(lane, state);
      }});
      return {status: 'prepared', slot: 'reverb', owner: r.owner, atFrame: r.atFrame, closeFrame: r.atFrame + closeRel, endFrame,
        detail: {tailFrames: endRel - closeRel, wet}};
    } catch (error) { return refuse('native-failure', message(error)); }
  }

  riser(request: RiserRequest): RackResult {
    try {
      const r = request, rate = this.context.sampleRate;
      const bpm = this.bpmRefusal(r?.bpm); if (bpm) return this.gate() ?? bpm;
      if (!(FX_SOURCE_LIMITS.riserBars as readonly number[]).includes(r.bars)) return this.gate() ?? refuse('over-cap', 'Riser length must be 2, 4 or 8 bars.');
      if (!Number.isSafeInteger(r.endFrame)) return this.gate() ?? refuse('invalid', 'Riser end must be a safe integer frame.');
      const frames = barFrames(r.bpm, rate, r.bars), start = r.endFrame - frames;
      const first = this.common('riser', r.owner, start); if (first) return first;
      const peak = r.peakDbfs ?? FX_RACK_LIMITS.riserMaxPeakDbfs;
      if (!Number.isFinite(peak) || peak > FX_RACK_LIMITS.riserMaxPeakDbfs) return refuse('over-cap', 'Riser peak must not exceed -12 dBFS.');
      const window = barFrames(r.bpm, rate, FX_RACK_LIMITS.riserWindowBars);
      const now = frameNow(this.context);
      for (let i = this.riserStarts.length - 1; i >= 0; i--) {
        const prior = this.riserStarts[i]!;
        if (prior.start + Math.max(prior.window, window) < now) { this.riserStarts.splice(i, 1); continue; }
        if (Math.abs(start - prior.start) < Math.max(prior.window, window)) return refuse('rate-cap', 'At most one riser per 8 bars.');
      }
      let rendered: FxBuffer;
      try { rendered = renderNoiseRiser({sampleRate: rate, bpm: r.bpm, bars: r.bars as 2 | 4 | 8, seed: r.seed, peakDbfs: peak}); }
      catch (error) { return refuse('invalid', message(error)); }
      const leaseBefore = this.leases.get('riser'), busyBefore = this.busy.get('riser');
      const played = this.playOneShot(rendered, start, this.graph!.riserIn); if (!('node' in played)) return played;
      this.riserStarts.push({start, window});
      this.lease('riser', r.owner, r.endFrame);
      this.scheduled.set('riser', {owner: r.owner, atFrame: start, busyBefore, leaseBefore, riserStart: start, undo: () => this.unplay(played.node)});
      return {status: 'prepared', slot: 'riser', owner: r.owner, atFrame: start, closeFrame: r.endFrame, endFrame: r.endFrame,
        detail: {frames, truePeak: rendered.truePeak}};
    } catch (error) { return refuse('native-failure', message(error)); }
  }

  impact(request: ImpactRequest): RackResult {
    try {
      const r = request, first = this.common('impact', r?.owner, r?.atFrame); if (first) return first;
      const rate = this.context.sampleRate, seconds = r.seconds ?? 1.5, peak = r.peakDbfs ?? FX_RACK_LIMITS.impactMaxPeakDbfs;
      if (!Number.isFinite(seconds) || seconds > FX_RACK_LIMITS.impactMaxSeconds || seconds < 0.1) return refuse('over-cap', 'Impact lasts 0.1 to 2 seconds.');
      if (!Number.isFinite(peak) || peak > FX_RACK_LIMITS.impactMaxPeakDbfs) return refuse('over-cap', 'Impact peak must not exceed -9 dBFS.');
      const busy = this.busyRefusal('impact', r.atFrame); if (busy) return busy;
      let rendered: FxBuffer;
      try { rendered = renderImpact({sampleRate: rate, seed: r.seed, seconds, peakDbfs: peak}); }
      catch (error) { return refuse('invalid', message(error)); }
      const busyBefore = this.busy.get('impact'), leaseBefore = this.leases.get('impact');
      const played = this.playOneShot(rendered, r.atFrame, this.graph!.impactIn); if (!('node' in played)) return played;
      const endFrame = r.atFrame + rendered.frames;
      this.busy.set('impact', endFrame); this.lease('impact', r.owner, endFrame);
      this.scheduled.set('impact', {owner: r.owner, atFrame: r.atFrame, busyBefore, leaseBefore, undo: () => this.unplay(played.node)});
      return {status: 'prepared', slot: 'impact', owner: r.owner, atFrame: r.atFrame, closeFrame: endFrame, endFrame,
        detail: {frames: rendered.frames, truePeak: rendered.truePeak}};
    } catch (error) { return refuse('native-failure', message(error)); }
  }

  private playOneShot(rendered: FxBuffer, startFrame: number, input: AudioNode): RackRefusal | {node: AudioBufferSourceNode} {
    const context = this.context;
    let source: AudioBufferSourceNode | null = null;
    try {
      const buffer = context.createBuffer(rendered.channels.length, rendered.frames, context.sampleRate);
      rendered.channels.forEach((channel, i) => buffer.copyToChannel(channel as Float32Array<ArrayBuffer>, i));
      source = context.createBufferSource(); source.buffer = buffer;
      source.connect(input);
      const node = source;
      node.onended = () => { this.playing.delete(node); try { node.disconnect(); } catch { /* already */ } };
      source.start(startFrame / context.sampleRate);
      this.playing.add(source);
      return {node: source};
    } catch (error) {
      try { source?.disconnect(); } catch { /* not connected */ }
      return refuse('native-failure', message(error));
    }
  }
  /** A one-shot that has not started yet: stopping it before its start time means it never plays. */
  private unplay(node: AudioBufferSourceNode): void {
    this.playing.delete(node);
    try { node.stop(); } catch { /* already stopped */ }
    try { node.disconnect(); } catch { /* already disconnected */ }
  }

  /**
   * S22 increment 4: withdraw the slot's prepared effect before anything of it is heard. Allowed only for the owner that
   * scheduled it (the DJ cannot withdraw a manual effect) and only while at least one render quantum remains before its
   * start; the slot's busy time and lease return to what they were. Nothing audible is touched: lane automation from an
   * earlier effect is restored exactly, and a one-shot that never started never plays.
   */
  cancel(slot: RackSlot, owner: RackOwner): {status: 'cancelled'; slot: RackSlot; atFrame: number} | RackRefusal {
    if (this.released) return refuse('rack-disabled', 'Rack is released.');
    if (this.disabled !== null) return refuse('rack-disabled', this.disabled);
    const effect = this.scheduled.get(slot), now = frameNow(this.context);
    if (!effect || effect.atFrame <= now) return refuse('invalid', `Nothing prepared in the ${slot} slot.`);
    if (effect.owner !== owner) return refuse('manual-owned', `The ${slot} effect was requested by ${effect.owner === 'you' ? 'you' : 'the DJ'}.`);
    if (effect.atFrame - now < CANCEL_GUARD_FRAMES) return refuse('too-soon', `The ${slot} effect starts within one render quantum.`);
    try { effect.undo(); } catch (error) { return refuse('native-failure', message(error)); }
    if (effect.busyBefore === undefined) this.busy.delete(slot); else this.busy.set(slot, effect.busyBefore);
    if (effect.leaseBefore === undefined) this.leases.delete(slot); else this.leases.set(slot, effect.leaseBefore);
    if (effect.riserStart !== undefined) {
      const at = this.riserStarts.findIndex(entry => entry.start === effect.riserStart);
      if (at >= 0) this.riserStarts.splice(at, 1);
    }
    this.scheduled.delete(slot);
    return {status: 'cancelled', slot, atFrame: effect.atFrame};
  }

  /** Lanes the rack schedules; FX off forces every one closed. */
  private allLanes(): Lane[] {
    const graph = this.graph;
    if (!graph) return [];
    return [graph.echoWet, graph.reverbWet, graph.oneShots, ...[...this.sources.values()].flatMap(s => [s.echo, s.reverb])];
  }
  private closeEverything(): number {
    const context = this.context, rate = context.sampleRate, now = frameNow(context);
    const silentBy = now + Math.round(FX_RACK_LIMITS.offFadeSeconds * rate);
    for (const lane of this.allLanes()) {
      try { lane.take(0); lane.setAutomatic(null); } catch { /* continue closing the rest */ }
    }
    const graph = this.graph;
    if (graph) {
      for (const param of [graph.delay.delayTime, graph.loop.frequency]) {
        try { param.cancelScheduledValues(now / rate); } catch { /* best effort */ }
      }
      try {
        const fb = graph.feedback.gain; fb.cancelScheduledValues(now / rate);
        fb.setValueAtTime(fb.value, now / rate); fb.linearRampToValueAtTime(0, silentBy / rate);
      } catch { /* best effort */ }
    }
    for (const source of this.playing) { try { source.stop(silentBy / rate); } catch { /* already stopped */ } }
    this.busy.clear(); this.leases.clear(); this.scheduled.clear();
    return silentBy;
  }

  /** FX off: sends closed and every wet return faded within 50 ms; pending one-shots stop. */
  fxOff(): {status: 'off'; silentByFrame: number} | RackRefusal {
    if (this.released) return refuse('rack-disabled', 'Rack is released.');
    if (this.disabled !== null) return refuse('rack-disabled', this.disabled);
    try {
      this.off = true;
      return {status: 'off', silentByFrame: this.closeEverything()};
    } catch (error) { return refuse('native-failure', message(error)); }
  }
  fxOn(): {status: 'on'} | RackRefusal {
    if (this.released) return refuse('rack-disabled', 'Rack is released.');
    if (this.disabled !== null) return refuse('rack-disabled', this.disabled);
    try {
      for (const lane of this.allLanes()) lane.giveBack();
      this.off = false;
      return {status: 'on'};
    } catch (error) { return refuse('native-failure', message(error)); }
  }

  snapshot(): {enabled: boolean; disabledReason: string | null; fxOff: boolean; latencyFrames: number;
    owners: Record<RackSlot, RackOwner>; busyUntil: Partial<Record<RackSlot, number>>; sources: string[]} {
    const now = frameNow(this.context);
    const busyUntil: Partial<Record<RackSlot, number>> = {};
    for (const [slot, end] of this.busy) if (end > now) busyUntil[slot] = end;
    return {enabled: this.enabled, disabledReason: this.disabled, fxOff: this.off, latencyFrames: this.latencyFrames,
      owners: {echo: this.owner('echo', now), reverb: this.owner('reverb', now), riser: this.owner('riser', now), impact: this.owner('impact', now)},
      busyUntil, sources: [...this.sources.keys()]};
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    for (const source of this.playing) { try { source.stop(); } catch { /* already */ } try { source.disconnect(); } catch { /* already */ } }
    this.playing.clear(); this.scheduled.clear();
    for (const id of [...this.sources.keys()]) this.disconnectSource(id);
    for (const node of this.graph?.nodes ?? []) { try { node.disconnect(); } catch { /* already */ } }
    try { this.limiter?.disconnect(); } catch { /* already */ }
    try { this.input.disconnect(); } catch { /* already */ }
    try { this.output.disconnect(); } catch { /* already */ }
  }
}
