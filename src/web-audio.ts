import {eligibleForPlayback, quartersToFrames, validatePackManifest} from './pack.js';
import type {AudioAsset, AudioPack, CueRoute} from './pack-types.js';
import type {AudioClock, ClockStamp, PlayableSource, SourceExit, SourceStart} from './playable-source.js';
import {createMixAutomationGraph, validateMixAutomation, type MixAutomation, type MixAutomationGraph, type MixAutomationOwner} from './mix-automation.js';
import {nativeRateInputAt, nativeRateOutputAt, validateNativeRate, type NativeRateRamp} from './time-pitch.js';

let nextGeneration = 1;

/** The context is the only time authority. No timers drive audio events. */
export class WebAudioClock implements AudioClock {
  private generation = nextGeneration++;
  constructor(readonly context: BaseAudioContext) {}
  get engineGeneration(): number { return this.generation; }
  get sampleRate(): number { return this.context.sampleRate; }
  get currentFrame(): number { return Math.ceil(this.context.currentTime * this.sampleRate); }
  invalidate(): void { this.generation = nextGeneration++; }
  stamp(frame: number): ClockStamp { return {engineGeneration: this.generation, frame}; }
}

export function requireAudio(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

/** Round in the file's domain first, then map to the single output clock. */
export function cueFrame(asset: AudioAsset, cueId: string, kind: 'entry' | 'exit', rate: number): number {
  const cue = asset.cues.find(c => c.id === cueId && c.kind === kind);
  requireAudio(asset.timing && cue, `Missing ${kind} cue: ${asset.id}/${cueId}`);
  const native = asset.timing.first_downbeat_frame +
    quartersToFrames(cue.position_quarters, asset.timing.bpm, asset.file.sample_rate);
  return Math.round(native * rate / asset.file.sample_rate);
}

export interface CheckedRoute {
  readonly route: CueRoute;
  readonly from: AudioAsset;
  readonly to: AudioAsset;
}

/** Recheck revisions, directed cues, tempo, overlap and harmony before planning. */
export function checkedRoute(pack: AudioPack, routeId: string, allowFixtures = false, allowUnreviewed = false): CheckedRoute {
  const parsed = validatePackManifest(pack);
  const route = parsed.routes.find(r => r.id === routeId);
  requireAudio(route, `No directed route: ${routeId}`);
  requireAudio(allowFixtures, 'This v0 route requires explicit fixture mode.');
  const from = parsed.assets.find(a => a.id === route.from.id && a.revision === route.from.revision)!;
  const to = parsed.assets.find(a => a.id === route.to.id && a.revision === route.to.revision)!;
  requireAudio(from.id !== to.id, 'The small player requires distinct A and B recordings.');
  requireAudio(eligibleForPlayback(from, allowFixtures, allowUnreviewed) && eligibleForPlayback(to, allowFixtures, allowUnreviewed),
    'Both recordings must have playback permission and eligible review status.');
  return {route, from, to};
}

export interface TransitionPlan extends CheckedRoute {
  readonly at: ClockStamp;
  readonly end: ClockStamp;
  readonly overlapFrames: number;
}

export function planTransition(pack: AudioPack, routeId: string, fromStart: SourceStart,
  clock: AudioClock, allowFixtures = false, leadFrames = 0, allowUnreviewed = false): TransitionPlan {
  const pair = checkedRoute(pack, routeId, allowFixtures, allowUnreviewed);
  requireAudio(fromStart.at.engineGeneration === clock.engineGeneration, 'Stale engine generation.');
  requireAudio(Number.isSafeInteger(fromStart.at.frame) && fromStart.at.frame >= 0 &&
    Number.isSafeInteger(leadFrames) && leadFrames >= 0, 'Invalid start or scheduling lead.');
  const entry = cueFrame(pair.from, fromStart.entryCueId, 'entry', clock.sampleRate);
  const exit = cueFrame(pair.from, pair.route.exit_cue, 'exit', clock.sampleRate);
  const frame = fromStart.at.frame + exit - entry;
  requireAudio(exit >= entry && frame >= clock.currentFrame + leadFrames,
    'The exit cue has passed or is too close. Restart A to schedule this transition.');
  const overlapFrames = quartersToFrames(pair.route.overlap_quarters, pair.from.timing!.bpm, clock.sampleRate);
  return {...pair, at: {engineGeneration: clock.engineGeneration, frame}, overlapFrames,
    end: {engineGeneration: clock.engineGeneration, frame: frame + overlapFrames}};
}

export interface DecodedRecording {
  readonly asset: AudioAsset;
  readonly buffer: AudioBuffer;
  /** Explicit prepare-time derivative; source identity/rights remain the original asset. */
  readonly processed?: {
    readonly sourceFrames: number;
    readonly outputFrames: number;
    readonly algorithm: string;
  };
  /** Set-only bounded render, followed by this original buffer at the prepared buffer's EOF. */
  readonly continuation?: {readonly buffer: AudioBuffer; readonly sourceFrame: number};
  readonly nativeRate?: NativeRateRamp;
}

export interface RecordingOptions {
  readonly allowFixtures?: boolean;
  readonly allowUnreviewed?: boolean;
  readonly fadeInFrames?: number;
  readonly fadeOutFrames?: number;
  /** Fixed per-entry gain outside all transition lanes; retained through native continuation. */
  readonly levelGain?: number;
  /** S20 physical deck automation; source lifetime gates stay independent of manual controls. */
  readonly mixer?: MixAutomationOwner & {setLifetime(start: number, end: number): void; releaseSource(): void};
}

/** S22: one equal-power splice step count; each lane is a piecewise-linear cos/sin curve with exact end points. */
export const SPLICE_STEPS = 8;
/** Schedules complementary equal-power gains: `out` 1 -> 0 and `into` 0 -> 1 over `frames` from `at`. */
export function scheduleEqualPowerSplice(out: AudioParam, into: AudioParam, at: number, frames: number, rate: number): void {
  out.setValueAtTime(1, at / rate); into.setValueAtTime(0, at / rate);
  for (let i = 1; i <= SPLICE_STEPS; i++) {
    const u = i / SPLICE_STEPS, t = (at + frames * u) / rate;
    out.linearRampToValueAtTime(i === SPLICE_STEPS ? 0 : Math.cos(u * Math.PI / 2), t);
    into.linearRampToValueAtTime(i === SPLICE_STEPS ? 1 : Math.sin(u * Math.PI / 2), t);
  }
}
/** S22 increment 2b: only the outgoing lane of {@link scheduleEqualPowerSplice} (used to restore a retimed exit). */
function scheduleEqualPowerOut(out: AudioParam, at: number, frames: number, rate: number): void {
  out.setValueAtTime(1, at / rate);
  for (let i = 1; i <= SPLICE_STEPS; i++) out.linearRampToValueAtTime(i === SPLICE_STEPS ? 0 : Math.cos(i / SPLICE_STEPS * Math.PI / 2), (at + frames * i / SPLICE_STEPS) / rate);
}
/**
 * S22 increment 2b: complementary linear (equal-gain) gains for a splice between two IDENTICAL signals (a loop engage:
 * the loop passage starts with the very samples the playing node plays), so the sum stays at unity instead of the
 * +3 dB an equal-power splice gives on fully correlated material.
 */
export function scheduleEqualGainSplice(out: AudioParam, into: AudioParam, at: number, frames: number, rate: number): void {
  out.setValueAtTime(1, at / rate); into.setValueAtTime(0, at / rate);
  out.linearRampToValueAtTime(0, (at + frames) / rate); into.linearRampToValueAtTime(1, (at + frames) / rate);
}
/** S22 increment 2b: live nudge bend timing (pure). The bend lasts a power-of-two number of render quanta, so the
 * rate 1 + offset / frames is exact in float32 and the read position lands on a whole frame; |rate - 1| <= 2%. */
export const LIVE_BEND_MAX_DEVIATION = 0.02;
export function liveBendFrames(offsetFrames: number): number {
  requireAudio(Number.isSafeInteger(offsetFrames) && offsetFrames !== 0, 'A live nudge needs a whole, non-zero frame offset.');
  let frames = 128;
  while (Math.abs(offsetFrames) / frames > LIVE_BEND_MAX_DEVIATION) frames *= 2;
  return frames;
}
/** S22 increment 2b: one scheduled slip loop or beat roll (engage splice into the passage, exit splice to the shadow). */
interface LoopState {
  readonly at: number; readonly engageEnd: number; readonly startNative: number;
  exitAt: number; exitEnd: number; exitNative: number;
  readonly passage: AudioBufferSourceNode; readonly passIn: GainNode; readonly loopMix: GainNode;
  exitNode: AudioBufferSourceNode; exitIn: GainNode;
  readonly splice: number;
  readonly rollback: {
    readonly oldNode: AudioBufferSourceNode; readonly oldEnded: AudioBufferSourceNode['onended'];
    readonly oldIn: GainNode | null; readonly outGain: GainNode; readonly createdOut: boolean;
    readonly carrier: LoopCarrier | null;
  };
}
/** S22 increment 2b: the loop path (passage and loop mix) that still carries a loop's exit node `node`. */
interface LoopCarrier {readonly node: AudioBufferSourceNode; readonly nodes: AudioBufferSourceNode[]; readonly gains: AudioNode[]}
/** S22: a playhead anchor: from `clock` on, the native recording plays at unity from `native`. */
export interface SegmentBase {readonly clock: number; readonly native: number}
interface SegmentState {
  readonly at: number; readonly end: number; readonly native: number;
  readonly rollback: {
    readonly oldNode: AudioBufferSourceNode; readonly oldEnded: AudioBufferSourceNode['onended'];
    readonly oldIn: GainNode | null; readonly outGain: GainNode; readonly createdOut: boolean;
    readonly finish: number; readonly natural: number;
    readonly previous: SegmentState | null;
    /** S22 increment 2b: the loop path that carried the spliced-out node (restored if the move is cancelled). */
    readonly carrier?: LoopCarrier | null;
  };
}

/** One-shot recording implementation of the S01 shared source seam. */
export class RecordedSource implements PlayableSource {
  readonly kind = 'recorded' as const;
  readonly reference;
  private phase: 'new' | 'prepared' | 'scheduled' | 'stopping' | 'ended' | 'released' = 'new';
  private clock: WebAudioClock | null = null;
  private generation = -1;
  private node: AudioBufferSourceNode | null = null;
  private continuationNode: AudioBufferSourceNode | null = null;
  /** Processed entry may still play while its already-scheduled native node owns a future exit. */
  private finishingEntryNode: AudioBufferSourceNode | null = null;
  private loopNode: AudioBufferSourceNode | null = null;
  private loopSplice: {original: GainNode; entry: GainNode} | null = null;
  private readonly entryRate: NativeRateRamp | null;
  private exitRate = false;
  private continuationAt: number | null = null;
  private gain: GainNode | null = null;
  private entryGain: GainNode | null = null;
  private levelNode: GainNode | null = null;
  private mixGraph: MixAutomationGraph | null = null;
  private start: SourceStart | null = null;
  private entryFrame = 0;
  private finishFrame = 0;
  private naturalEndFrame = 0;
  private transitionFrame: number | null = null;
  /** S18: owner-clock frame where a mix entry's automation reaches its neutral final values. */
  private mixEntryEndFrame: number | null = null;
  private readonly fadeIn: number;
  private readonly fadeOut: number;
  private readonly fixedLevelGain: number;
  /** S22: a mapped mix entry gates its gain at prepared EOF; a playhead move re-places that gate. */
  private eofGate = false;
  /** S22 playhead moves: anchors in order, the current node's fade-in gain and the spliced-out node. */
  private readonly bases: SegmentBase[] = [];
  private segIn: GainNode | null = null;
  private segSpent: {nodes: AudioBufferSourceNode[]; gains: AudioNode[]} | null = null;
  private segment: SegmentState | null = null;
  /** S22 increment 2b: the latest slip loop / beat roll and live-nudge bend (kept until the next move). */
  private loop: LoopState | null = null;
  private bend: {readonly at: number; readonly end: number; readonly offset: number} | null = null;
  private carrier: LoopCarrier | null = null;

  constructor(private readonly context: BaseAudioContext, readonly recording: DecodedRecording,
    private readonly destination: AudioNode, private readonly options: RecordingOptions = {}) {
    this.reference = {id: recording.asset.id, revision: recording.asset.revision};
    this.fadeIn = options.fadeInFrames ?? 0;
    this.fadeOut = options.fadeOutFrames ?? 0;
    this.fixedLevelGain = options.levelGain ?? 1;
    this.entryRate = recording.nativeRate ? {...recording.nativeRate} : null;
    requireAudio(Number.isFinite(this.levelGain) && this.levelGain > 0 && this.levelGain <= 4, 'Recording level gain must be positive and at most +12 dB.');
    requireAudio([this.fadeIn, this.fadeOut].every(n => Number.isSafeInteger(n) && n >= 0),
      'Fades must use nonnegative integer output frames.');
  }

  async prepare(clock: AudioClock): Promise<void> {
    requireAudio(this.phase === 'new', 'Prepare a source once.');
    requireAudio(clock instanceof WebAudioClock && clock.context === this.context,
      'A source must retain its owner context and clock by identity.');
    requireAudio(this.destination.context === this.context, 'Output belongs to another context.');
    const {asset, buffer} = this.recording;
    requireAudio(asset.source_kind === 'recording' && asset.timing, 'A recorded source requires recording timing.');
    requireAudio(eligibleForPlayback(asset, this.options.allowFixtures, this.options.allowUnreviewed), 'Recording is not eligible for playback.');
    const sourceFrames = Math.round(asset.file.frames * clock.sampleRate / asset.file.sample_rate);
    const processed = this.recording.processed;
    if (this.entryRate) { validateNativeRate(this.entryRate, clock.sampleRate); requireAudio(!processed && this.entryRate.end === 1, 'Native entry rate must settle to original PCM at unity.'); }
    if (processed !== undefined) requireAudio(processed && Number.isSafeInteger(processed.sourceFrames) &&
      Math.abs(processed.sourceFrames - sourceFrames) <= 1 &&
      Number.isSafeInteger(processed.outputFrames) && processed.outputFrames > 0 &&
      processed.outputFrames === buffer.length && typeof processed.algorithm === 'string' &&
      processed.algorithm.length > 0 && processed.algorithm.length <= 128,
    'Processed recording needs explicit original/rendered frames and its algorithm version.');
    requireAudio(buffer.sampleRate === clock.sampleRate && buffer.numberOfChannels === asset.file.channels &&
      (processed !== undefined || Math.abs(buffer.length - sourceFrames) <= 1),
    'Decoded buffer does not match the recording and output sample rate.');
    const continuation = this.recording.continuation;
    if (continuation) requireAudio(processed && continuation.buffer.sampleRate === clock.sampleRate &&
      continuation.buffer.numberOfChannels === asset.file.channels && Math.abs(continuation.buffer.length - sourceFrames) <= 1 &&
      Number.isSafeInteger(continuation.sourceFrame) && continuation.sourceFrame > 0 && continuation.sourceFrame < continuation.buffer.length,
    'A native continuation needs the original recording and an explicit native join offset.');
    this.clock = clock;
    this.generation = clock.engineGeneration;
    this.node = this.context.createBufferSource();
    this.node.buffer = buffer;
    if (this.entryRate) this.node.playbackRate.value = this.entryRate.start;
    this.gain = this.context.createGain();
    if (continuation) {
      this.entryGain = this.context.createGain();
      this.entryGain.connect(this.gain);
    }
    this.node.connect(this.entryGain ?? this.gain);
    if (this.levelGain !== 1) {
      this.levelNode = this.context.createGain(); this.levelNode.gain.value = this.levelGain;
      this.gain.connect(this.levelNode); this.levelNode.connect(this.destination);
    } else this.gain.connect(this.destination);
    const entryNode = this.node;
    this.node.onended = () => {
      entryNode.disconnect();
      if (continuation) {
        this.entryGain?.disconnect(); this.entryGain = null;
        if (this.finishingEntryNode === entryNode) this.finishingEntryNode = null;
        return; // the already-scheduled native continuation owns EOF
      }
      if (this.loopNode) return;
      if (this.phase !== 'released') this.phase = 'ended';
      this.gain?.disconnect();
      this.levelNode?.disconnect();
      this.mixGraph?.release(); this.mixGraph = null;
      this.options.mixer?.releaseSource();
    };
    if (continuation) {
      this.continuationNode = this.context.createBufferSource();
      this.continuationNode.buffer = continuation.buffer;
      this.continuationNode.connect(this.gain);
      const nativeNode = this.continuationNode;
      nativeNode.onended = () => {
        nativeNode.disconnect();
        if (this.loopNode) return;
        if (this.phase !== 'released') this.phase = 'ended';
        this.gain?.disconnect();
        this.levelNode?.disconnect();
        this.mixGraph?.release(); this.mixGraph = null;
        this.options.mixer?.releaseSource();
      };
    }
    this.phase = 'prepared';
  }

  scheduleStart(start: SourceStart): void {
    requireAudio(this.phase === 'prepared', 'Prepare before start; start each source once.');
    requireAudio(!this.recording.processed && !this.entryRate, 'A processed/native-rate recording needs an explicit mapped mix entry.');
    this.checkStamp(start.at);
    const entry = cueFrame(this.recording.asset, start.entryCueId, 'entry', this.clock!.sampleRate);
    requireAudio(entry < this.recording.buffer.length && entry + this.fadeIn <= this.recording.buffer.length,
      'Entry/fade exceeds decoded audio.');
    const when = start.at.frame / this.clock!.sampleRate;
    this.gain!.gain.setValueAtTime(this.fadeIn ? 0 : 1, when);
    if (this.fadeIn) this.gain!.gain.linearRampToValueAtTime(1, (start.at.frame + this.fadeIn) / this.clock!.sampleRate);
    this.node!.start(when, entry / this.clock!.sampleRate);
    this.start = start;
    this.entryFrame = entry;
    this.finishFrame = start.at.frame + this.recording.buffer.length - entry;
    this.naturalEndFrame = this.finishFrame;
    this.phase = 'scheduled';
    this.options.mixer?.setLifetime(this.start!.at.frame, this.finishFrame);
  }

  /** Analyzed/processed entry in decoded output frames; no authored cue is rewritten. */
  scheduleMixStart(at: ClockStamp, entryOffsetFrames: number, automation: MixAutomation): void {
    requireAudio(this.phase === 'prepared', 'Prepare before start; start each source once.');
    this.checkStamp(at);
    validateMixAutomation(automation, this.clock!.sampleRate);
    requireAudio(Number.isSafeInteger(entryOffsetFrames) && entryOffsetFrames >= 0 &&
      entryOffsetFrames + (this.entryRate ? nativeRateInputAt(this.entryRate, automation.durationFrames) : automation.durationFrames) <= this.recording.buffer.length,
    'Analyzed entry/automation exceeds prepared audio.');
    requireAudio(automation.gain[0]!.value === 0, 'An incoming mix must start at zero gain.');
    const graph = createMixAutomationGraph(this.context, this.node!, this.entryGain ?? this.gain!, at.frame, automation, this.options.mixer);
    const lifetime = this.entryRate ? Math.round(nativeRateOutputAt(this.entryRate, this.recording.buffer.length - entryOffsetFrames)) : this.playbackFrames - entryOffsetFrames;
    let entryStarted = false, nativeStarted = false;
    try {
      // The mix curve owns this entrance; constructor fades belong to authored cues only.
      this.gain!.gain.setValueAtTime(1, at.frame / this.clock!.sampleRate);
      // Gate native filter tails at prepared EOF; onended is cleanup, never an audio deadline.
      // Native playbackRate is k-rate. Let native EOF close B, never gate it at the analytic
      // endpoint; retain a two-quantum lifecycle guard for the nominal map's block error.
      if (!this.entryRate) this.gain!.gain.setValueAtTime(0,
        (at.frame + lifetime) / this.clock!.sampleRate);
      this.eofGate = !this.entryRate;
      if (this.entryRate) this.scheduleRate(this.node!, this.entryRate, at.frame);
      this.node!.start(at.frame / this.clock!.sampleRate, entryOffsetFrames / this.clock!.sampleRate);
      entryStarted = true;
      if (this.recording.continuation) {
        this.continuationAt = at.frame + this.recording.buffer.length - entryOffsetFrames;
        this.continuationNode!.start(this.continuationAt / this.clock!.sampleRate,
          this.recording.continuation.sourceFrame / this.clock!.sampleRate);
        nativeStarted = true;
        // Gate filter tails at the PCM seam, independently of the native continuation.
        this.entryGain!.gain.setValueAtTime(0, this.continuationAt / this.clock!.sampleRate);
      }
    } catch (error) {
      // Preserve the scheduling failure even if a native cleanup call also fails. The caller
      // still releases/disconnects both prepared nodes, including the future continuation.
      try { if (entryStarted) this.node!.stop(this.context.currentTime); } catch { /* release disconnects it */ }
      try { if (nativeStarted) this.continuationNode!.stop(this.context.currentTime); } catch { /* release disconnects it */ }
      try { graph.restore(); } catch { /* caller releases the prepared source */ }
      try { this.gain!.gain.cancelScheduledValues(at.frame / this.clock!.sampleRate); } catch { /* preserve original error */ }
      this.eofGate = false;
      throw error;
    }
    this.mixGraph = graph;
    const nyquist = this.clock!.sampleRate / 2;
    // Only an entry that ends exactly neutral may later be replaced by the direct connection.
    this.mixEntryEndFrame = !automation.echo && automation.gain.at(-1)!.value === 1 &&
      automation.lowShelfDb.at(-1)!.value === 0 && automation.highPassHz.at(-1)!.value === 0 &&
      automation.lowPassHz.at(-1)!.value === nyquist ? at.frame + automation.durationFrames : null;
    this.start = {at: {...at}, entryCueId: 'mix-entry'};
    this.entryFrame = entryOffsetFrames;
    this.finishFrame = at.frame + lifetime + (this.entryRate ? 256 : 0);
    this.naturalEndFrame = this.finishFrame;
    this.phase = 'scheduled';
    this.options.mixer?.setLifetime(this.start!.at.frame, this.finishFrame);
  }

  getValidExits(): readonly SourceExit[] {
    requireAudio(this.phase === 'prepared' || this.phase === 'scheduled', 'Source must be ready.');
    requireAudio(!this.recording.processed && !this.entryRate, 'Processed/native-rate audio requires explicitly mapped mix offsets.');
    this.checkGeneration();
    return this.recording.asset.cues.filter(c => c.kind === 'exit').map(c => ({cueId: c.id,
      offsetFrames: cueFrame(this.recording.asset, c.id, 'exit', this.clock!.sampleRate)}));
  }

  /** The fade starts at the exit cue. A caller may choose its length for this one exit (S05 tail bar). */
  transitionOut(exitCueId: string, at: ClockStamp, fadeOutFrames = this.fadeOut): void {
    requireAudio(this.phase === 'scheduled' && this.start, 'Start before transition; transition once.');
    requireAudio(!this.recording.processed && !this.entryRate && !this.mixGraph, 'Use mapped mix offsets for an opt-in processed/native-rate source.');
    this.checkStamp(at);
    requireAudio(Number.isSafeInteger(fadeOutFrames) && fadeOutFrames >= 0, 'Fades must use nonnegative integer output frames.');
    const cue = cueFrame(this.recording.asset, exitCueId, 'exit', this.clock!.sampleRate);
    const expected = this.bases.length ? this.clockFrameAtNative(cue) : this.start.at.frame + cue - this.entryFrame;
    requireAudio(at.frame >= this.moveEnd, 'An exit must wait for the playhead move to finish splicing.');
    requireAudio(at.frame === expected && at.frame >= this.start.at.frame, 'Transition must align to the selected exit cue.');
    requireAudio(at.frame + fadeOutFrames <= this.finishFrame, 'Transition fade exceeds decoded audio.');
    const when = at.frame / this.clock!.sampleRate, end = (at.frame + fadeOutFrames) / this.clock!.sampleRate;
    this.gain!.gain.setValueAtTime(1, when);
    if (fadeOutFrames) this.gain!.gain.linearRampToValueAtTime(0, end);
    else this.gain!.gain.setValueAtTime(0, when);
    this.node!.stop(end);
    this.finishFrame = at.frame + fadeOutFrames;
    this.transitionFrame = at.frame;
    this.phase = 'stopping';
    this.options.mixer?.setLifetime(this.start!.at.frame, this.finishFrame);
  }

  /** Exit at the analyzed decoded-frame offset, with every move on the owner clock. */
  transitionMixOut(at: ClockStamp, sourceOffsetFrames: number, automation: MixAutomation,
    extra: {readonly rate?: NativeRateRamp; readonly loopBuffer?: AudioBuffer} = {}): void {
    requireAudio(this.phase === 'scheduled' && this.start && !this.mixGraph,
      'Start before a mix exit; one automation graph owns each source.');
    this.checkStamp(at);
    const rate = this.clock!.sampleRate;
    requireAudio(this.continuationAt === null || at.frame >= this.continuationAt,
      'A following mix exit must wait for the scheduled native join.');
    validateMixAutomation(automation, rate);
    requireAudio(!automation.echo || this.levelGain === 1, 'Echo master return requires unity fixed source gain.');
    const base = this.bases.at(-1);
    requireAudio(Number.isSafeInteger(sourceOffsetFrames) && sourceOffsetFrames >= (base ? base.native : this.entryFrame) &&
      at.frame === (base || this.entryRate ? this.clockFrameAtNative(sourceOffsetFrames) : this.start.at.frame + sourceOffsetFrames - this.entryFrame),
    'Mix exit must align to the analyzed source offset.');
    requireAudio(at.frame >= this.moveEnd, 'A mix exit must wait for the playhead move to finish splicing.');
    if (extra.rate) validateNativeRate(extra.rate, rate);
    const consumed = extra.rate ? nativeRateInputAt(extra.rate, automation.durationFrames) : automation.durationFrames;
    requireAudio(extra.loopBuffer ? extra.loopBuffer.length === automation.durationFrames && extra.loopBuffer.sampleRate === rate &&
      extra.loopBuffer.numberOfChannels === this.recording.buffer.numberOfChannels :
      sourceOffsetFrames + consumed <= this.playbackFrames &&
        // A new rate changes the clock-domain EOF; decoded consumption remains the tail bound.
        (extra.rate !== undefined || at.frame + automation.durationFrames <= this.finishFrame),
      'Mix exit automation exceeds decoded audio.');
    requireAudio(automation.gain[0]!.value === 1 && automation.gain.at(-1)!.value === 0 &&
      automation.lowShelfDb[0]!.value === 0 && automation.highPassHz[0]!.value === 0 &&
      automation.lowPassHz[0]!.value === rate / 2,
    'An outgoing mix starts neutral and ends at zero gain.');
    let loop: AudioBufferSourceNode | null = null, graph: MixAutomationGraph | null = null;
    let original: GainNode | null = null, entry: GainNode | null = null;
    try {
      if (extra.loopBuffer) {
        loop = this.context.createBufferSource(); loop.buffer = extra.loopBuffer;
        original = this.context.createGain(); entry = this.context.createGain();
        this.loopSplice = {original, entry};
        entry.connect(this.gain!); loop.connect(entry);
      }
      graph = createMixAutomationGraph(this.context, loop ?? this.tail, this.loopSplice?.entry ?? this.gain!, at.frame, automation, this.options.mixer);
      if (extra.rate) {
        // A settled mix entry may have a unity-rate EOF gate beyond this exit's start.
        this.gain!.gain.cancelScheduledValues(this.naturalEndFrame / rate);
        this.scheduleRate(this.node!, extra.rate, at.frame); this.exitRate = true;
      }
      if (loop) {
        loop.start(at.frame / rate); loop.stop((at.frame + automation.durationFrames) / rate);
        // Native-rate k-rate integration can be a quantum away from the nominal sample.
        // Complementary 20ms branches splice the continuing actual A into the finite loop.
        const splice = this.loopSplice!, end = (at.frame + Math.round(rate * 0.02)) / rate;
        splice.entry.gain.setValueAtTime(0, at.frame / rate); splice.entry.gain.linearRampToValueAtTime(1, end);
        this.tail.disconnect(); this.tail.connect(splice.original); splice.original.connect(this.gain!);
        splice.original.gain.setValueAtTime(1, at.frame / rate); splice.original.gain.linearRampToValueAtTime(0, end);
        this.node!.stop(end);
      } else this.node!.stop((at.frame + automation.durationFrames) / rate);
    } catch (error) {
      try { loop?.stop(this.context.currentTime); } catch { /* release below */ }
      try { graph?.restore(); } catch { /* preserve the scheduling error; caller releases B */ }
      loop?.disconnect();
      this.restoreLoopSplice();
      original?.disconnect(); entry?.disconnect(); // also cover a partial splice allocation
      if (extra.rate) { this.node!.playbackRate.cancelScheduledValues(at.frame / rate); this.node!.playbackRate.setValueAtTime(1, at.frame / rate); this.exitRate = false; }
      if (extra.rate && this.start.entryCueId === 'mix-entry' && !this.entryRate)
        this.gain!.gain.setValueAtTime(0, this.naturalEndFrame / rate);
      try { this.node!.stop(this.naturalEndFrame / rate); } catch { /* retain original scheduling error */ }
      throw error;
    }
    if (loop) {
      this.loopNode = loop;
      loop.onended = () => { loop.disconnect(); if (this.phase !== 'released') this.phase = 'ended'; this.gain?.disconnect(); this.levelNode?.disconnect(); this.mixGraph?.release(); this.mixGraph = null; this.options.mixer?.releaseSource(); };
    }
    this.mixGraph = graph;
    this.finishFrame = at.frame + automation.durationFrames;
    this.transitionFrame = at.frame;
    this.phase = 'stopping';
    this.options.mixer?.setLifetime(this.start!.at.frame, this.finishFrame);
  }

  /**
   * S18 set mode: once a mix entry's automation has finished, every lane holds its neutral end
   * value (unity gain, open filters), so the entry graph is replaced by the direct connection.
   * The source can then own one later mix exit. Refused before the entry has completed or
   * when the entry automation did not end neutral.
   */
  settleMixEntry(): boolean {
    if (this.mixEntryEndFrame === null || !this.mixGraph || this.transitionFrame !== null) return false;
    this.checkGeneration();
    if (this.clock!.currentFrame < this.mixEntryEndFrame) return false;
    this.mixGraph.restore(); this.mixGraph = null;
    if (this.continuationNode) {
      if (this.clock!.currentFrame < this.continuationAt!) this.finishingEntryNode = this.node;
      else {
        this.node!.onended = null; this.node!.disconnect();
        this.entryGain?.disconnect(); this.entryGain = null;
      }
      this.node = this.continuationNode; this.continuationNode = null;
    }
    this.mixEntryEndFrame = null;
    return true;
  }

  /** Restore the original start envelope and finish only before an exit has begun. */
  cancelTransition(): boolean {
    if (this.transitionFrame === null) return true;
    this.checkGeneration();
    if (this.clock!.currentFrame >= this.transitionFrame) return false;
    this.mixGraph?.restore(); this.mixGraph = null;
    const transitionFrame = this.transitionFrame;
    const rate = this.clock!.sampleRate;
    if (this.loopNode) { this.loopNode.onended = null; this.loopNode.stop(this.context.currentTime); this.loopNode.disconnect(); this.loopNode = null; }
    this.restoreLoopSplice();
    if (this.exitRate) { this.node!.playbackRate.cancelScheduledValues(transitionFrame / rate); this.node!.playbackRate.setValueAtTime(1, transitionFrame / rate); this.exitRate = false; }
    this.gain!.gain.cancelScheduledValues(transitionFrame / rate);
    // A future exit may share a timestamp with an original start-envelope event.
    // Recreate any such event removed by cancelScheduledValues.
    if (this.start!.at.frame >= transitionFrame) {
      this.gain!.gain.setValueAtTime(this.fadeIn ? 0 : 1, this.start!.at.frame / rate);
    }
    if (this.fadeIn && this.start!.at.frame + this.fadeIn >= transitionFrame) {
      this.gain!.gain.linearRampToValueAtTime(1, (this.start!.at.frame + this.fadeIn) / rate);
    }
    // S18: a settled mix entry keeps its prepared-EOF gate, which cancelScheduledValues removed.
    if (this.start!.entryCueId === 'mix-entry' && !this.entryRate) this.gain!.gain.setValueAtTime(0, this.naturalEndFrame / rate);
    // Web Audio replaces a future scheduled stop when stop() is called again.
    this.node!.stop(this.naturalEndFrame / rate);
    this.finishFrame = this.naturalEndFrame;
    this.transitionFrame = null;
    this.phase = 'scheduled';
    this.options.mixer?.setLifetime(this.start!.at.frame, this.finishFrame);
    return true;
  }

  stop(at: ClockStamp): void {
    requireAudio(this.phase === 'scheduled', 'Start before stop.');
    this.checkStamp(at);
    requireAudio(at.frame >= this.start!.at.frame, 'Stop follows start; use release to cancel a future start.');
    const when = at.frame / this.clock!.sampleRate;
    this.gain!.gain.cancelScheduledValues(when);
    this.gain!.gain.setValueAtTime(0, when);
    this.node!.stop(when);
    this.continuationNode?.stop(when);
    this.finishingEntryNode?.stop(when);
    this.loopNode?.stop(when);
    if (this.segment && at.frame < this.segment.end) this.segment.rollback.oldNode.stop(when);
    if (this.loop && at.frame < this.loop.exitEnd) {
      this.loop.passage.stop(when);
      if (at.frame < this.loop.engageEnd) this.loop.rollback.oldNode.stop(when);
    }
    this.finishFrame = at.frame;
    this.phase = 'stopping';
    this.options.mixer?.setLifetime(this.start!.at.frame, this.finishFrame);
  }

  /** Cleanup stays legal after invalidation, and cancels a not-yet-started voice. */
  release(): void {
    if (this.phase === 'released') return;
    if (this.node) {
      this.node.onended = null;
      if (this.start) this.node.stop(this.context.currentTime);
      this.node.disconnect();
      this.gain!.disconnect();
    }
    if (this.continuationNode) {
      this.continuationNode.onended = null;
      if (this.start) this.continuationNode.stop(this.context.currentTime);
      this.continuationNode.disconnect(); this.continuationNode = null;
    }
    if (this.finishingEntryNode) {
      this.finishingEntryNode.onended = null; this.finishingEntryNode.stop(this.context.currentTime);
      this.finishingEntryNode.disconnect(); this.finishingEntryNode = null;
    }
    if (this.loopNode) { this.loopNode.onended = null; this.loopNode.stop(this.context.currentTime); this.loopNode.disconnect(); this.loopNode = null; }
    this.loopSplice?.original.disconnect(); this.loopSplice?.entry.disconnect(); this.loopSplice = null;
    this.releaseSpent(true);
    if (this.carrier) { this.segSpent = {nodes: [...this.carrier.nodes], gains: [...this.carrier.gains]}; this.carrier = null; this.releaseSpent(true); }
    this.loop = null; this.bend = null;
    this.segIn?.disconnect(); this.segIn = null; this.segment = null;
    this.mixGraph?.release(); this.mixGraph = null;
    this.entryGain?.disconnect(); this.entryGain = null;
    this.levelNode?.disconnect(); this.levelNode = null;
    this.options.mixer?.releaseSource();
    this.phase = 'released';
    this.node = null;
    this.gain = null;
    this.clock = null;
  }

  get endFrame(): number { return this.finishFrame; }
  get levelGain(): number { return this.fixedLevelGain; }
  get nativeRate(): NativeRateRamp | null { return this.entryRate ? {...this.entryRate} : null; }
  nativeFrameAtClock(clockFrame: number): number {
    requireAudio(this.start, 'A native map needs a scheduled start.');
    const base = this.baseAt(clockFrame);
    if (base) return base.native + clockFrame - base.clock;
    return this.entryFrame + Math.ceil(this.entryRate ? nativeRateInputAt(this.entryRate, clockFrame - this.start.at.frame) : clockFrame - this.start.at.frame);
  }
  clockFrameAtNative(nativeFrame: number): number {
    requireAudio(this.start, 'A native map needs a scheduled start.');
    const base = this.bases.at(-1);
    if (base) return base.clock + nativeFrame - base.native;
    return this.start.at.frame + Math.round(this.entryRate ? nativeRateOutputAt(this.entryRate, nativeFrame - this.entryFrame) : nativeFrame - this.entryFrame);
  }
  private scheduleRate(node: AudioBufferSourceNode, ramp: NativeRateRamp, at: number): void {
    node.playbackRate.setValueAtTime(ramp.start, at / this.clock!.sampleRate);
    node.playbackRate.linearRampToValueAtTime(ramp.end, (at + ramp.frames) / this.clock!.sampleRate);
  }
  private restoreLoopSplice(): void {
    if (!this.loopSplice) return;
    this.loopSplice.original.disconnect(); this.loopSplice.entry.disconnect(); this.loopSplice = null;
    this.tail.disconnect(); this.tail.connect(this.gain!);
  }
  /** Virtual frames: bounded processed entry followed by untouched native PCM (native frames after a playhead move). */
  get playbackFrames(): number {
    if (this.bases.length) return this.nativeRecording.buffer.length;
    const native = this.recording.continuation;
    return this.recording.buffer.length + (native ? native.buffer.length - native.sourceFrame : 0);
  }
  get nativeRecording(): DecodedRecording {
    return this.recording.continuation ? {asset: this.recording.asset, buffer: this.recording.continuation.buffer} : this.recording;
  }

  // -------------------------------------------------------------------------------------------
  // S22 increment 1: playhead moves (beat jump) as transactional equal-power splices
  // -------------------------------------------------------------------------------------------

  /** The node feeding the source gain (a playhead move's fade-in gain once one has happened). */
  private get tail(): AudioNode { return this.segIn ?? this.node!; }
  /** Playhead anchors, oldest first (empty until a move is scheduled). */
  get segmentBases(): readonly SegmentBase[] { return this.bases.map(b => ({...b})); }
  private baseAt(clockFrame: number): SegmentBase | null {
    for (let i = this.bases.length - 1; i >= 0; i--) if (clockFrame >= this.bases[i]!.clock) return this.bases[i]!;
    return null;
  }
  /** Native frame playing at an audio-clock frame once the entry has reached native PCM (after a native join too). */
  playheadNative(clockFrame: number): number {
    requireAudio(this.start, 'A native map needs a scheduled start.');
    const join = this.recording.continuation;
    if (!this.baseAt(clockFrame) && join && this.continuationAt !== null && clockFrame >= this.continuationAt) {
      return join.sourceFrame + clockFrame - this.continuationAt;
    }
    return this.nativeFrameAtClock(clockFrame);
  }
  /** The latest scheduled playhead move, if any: its fire frame, splice end and native target. */
  get pendingSegment(): {readonly at: number; readonly end: number; readonly native: number} | null {
    // S22 increment 2b: a loop's (re)scheduled exit, or a bend's end, is the latest move once one is scheduled.
    if (this.bend && this.bases.at(-1)?.clock === this.bend.end) return {at: this.bend.at, end: this.bend.end, native: this.bases.at(-1)!.native};
    if (this.loop && this.bases.at(-1)?.clock === this.loop.exitAt) return {at: this.loop.exitAt, end: this.loop.exitEnd, native: this.loop.exitNative};
    return this.segment ? {at: this.segment.at, end: this.segment.end, native: this.segment.native} : null;
  }
  /** S22 increment 2b: the audio-clock frame after which no scheduled move (splice, loop, bend) is still running. */
  get moveEnd(): number {
    return Math.max(this.segment?.end ?? -Infinity, this.loop?.exitEnd ?? -Infinity, this.bend?.end ?? -Infinity);
  }
  /** S22 increment 2b: the latest scheduled slip loop / beat roll (engage, exit and the native line the shadow follows). */
  get loopState(): {readonly at: number; readonly engageEnd: number; readonly startNative: number; readonly exitAt: number;
    readonly exitEnd: number; readonly exitNative: number} | null {
    const l = this.loop;
    return l ? {at: l.at, engageEnd: l.engageEnd, startNative: l.startNative, exitAt: l.exitAt, exitEnd: l.exitEnd, exitNative: l.exitNative} : null;
  }
  get bendState(): {readonly at: number; readonly end: number; readonly offset: number} | null { return this.bend ? {...this.bend} : null; }

  /**
   * Why this source cannot take a playhead move now, or null when it can: it must play the native recording at
   * unity with a settled entry (no entry automation, rate ramp or processed audio left), no exit and no splice in
   * progress. `ignoreExit` reports readiness as if a not-yet-audible exit were cancelled first.
   */
  segmentReadiness(now: number, ignoreExit = false): string | null {
    if (this.phase !== 'scheduled' && this.phase !== 'stopping') return 'The deck is not playing.';
    if (!this.start || now < this.start.at.frame) return 'The song has not started yet.';
    if (this.transitionFrame !== null) {
      if (now >= this.transitionFrame) return 'The handover is audible on this deck.';
      if (!ignoreExit) return 'A handover exit is scheduled on this deck.';
    } else if (this.phase === 'stopping') return 'The deck is stopping.';
    else if (this.mixGraph || this.mixEntryEndFrame !== null) return 'The entry automation still owns this deck (the mix has not settled).';
    if (this.continuationNode || this.finishingEntryNode || (this.continuationAt !== null && now < this.continuationAt)) {
      return 'The processed entry has not reached the native recording yet.';
    }
    if (this.entryRate && !this.bases.length && now < this.start.at.frame + this.entryRate.frames + 256) return 'The entry speed ramp has not finished.';
    if (this.node!.buffer !== this.nativeRecording.buffer || (this.recording.processed && !this.recording.continuation)) {
      return 'This deck plays processed audio with no native join.';
    }
    if (this.segment && now < this.segment.end) return 'A playhead move is still splicing.';
    if (this.loop && now < this.loop.exitEnd) return 'A loop or roll is playing on this deck (release it first).';
    if (this.bend && now < this.bend.end) return 'A live nudge is still bending the playback speed.';
    if (now >= this.finishFrame) return 'The song has ended.';
    return null;
  }

  /**
   * S22 increment 3b: why the deck's native grid cannot time a beat-synced effect now, or null when it can. Unlike a
   * playhead move, an effect does not touch the source, so a scheduled or audible handover exit, a loop or a splice is
   * fine; only audio that is not the native recording at unity speed (a processed entry, an entry or exit speed ramp)
   * would put the grid in the wrong place.
   */
  effectSyncProblem(now: number): string | null {
    if (this.phase !== 'scheduled' && this.phase !== 'stopping') return 'The deck is not playing.';
    if (!this.start || now < this.start.at.frame) return 'The song has not started yet.';
    if (now >= this.finishFrame) return 'The song has ended.';
    if (this.continuationNode || this.finishingEntryNode || (this.continuationAt !== null && now < this.continuationAt)) {
      return 'The deck still plays its processed entry; effects sync once it reaches the native recording.';
    }
    if (this.entryRate && !this.bases.length && now < this.start.at.frame + this.entryRate.frames + 256) return 'The entry speed ramp has not finished.';
    if (!this.node || this.node.buffer !== this.nativeRecording.buffer || (this.recording.processed && !this.recording.continuation)) {
      return 'This deck plays processed audio with no native join.';
    }
    if (this.exitRate && this.transitionFrame !== null && now >= this.transitionFrame) return 'The deck is in its exit speed ramp.';
    return null;
  }

  /**
   * Moves the playhead at `at` to `nativeFrame` of the native recording: a new buffer source on the same native
   * buffer starts there while the playing node stops after `spliceFrames`, through complementary equal-power gains.
   * Transactional: if any native call fails, everything is rolled back and the old node keeps playing unchanged.
   */
  scheduleSegment(at: ClockStamp, nativeFrame: number, spliceFrames = Math.round(0.01 * (this.clock?.sampleRate ?? 48000))): void {
    this.checkStamp(at);
    const now = this.clock!.currentFrame, rate = this.clock!.sampleRate;
    const why = this.segmentReadiness(now);
    requireAudio(why === null, why ?? '');
    const native = this.nativeRecording.buffer;
    requireAudio(Number.isSafeInteger(nativeFrame) && nativeFrame >= 0 && nativeFrame < native.length, 'The playhead target is outside the recording.');
    requireAudio(Number.isSafeInteger(spliceFrames) && spliceFrames > 0, 'A splice needs a positive whole number of frames.');
    requireAudio(at.frame + spliceFrames < this.finishFrame, 'The playhead move must finish before the song ends.');
    const t = (frame: number): number => frame / rate;
    const oldNode = this.node!, oldEnded = oldNode.onended, oldIn = this.segIn;
    const finish = this.finishFrame, natural = this.naturalEndFrame;
    const newFinish = at.frame + native.length - nativeFrame;
    let next: AudioBufferSourceNode | null = null, inGain: GainNode | null = null, outGain: GainNode | null = null;
    let createdOut = false, rewired = false, started = false;
    try {
      next = this.context.createBufferSource(); next.buffer = native;
      inGain = this.context.createGain(); inGain.gain.value = 0;
      if (oldIn) outGain = oldIn; else { outGain = this.context.createGain(); createdOut = true; }
      scheduleEqualPowerSplice(outGain.gain, inGain.gain, at.frame, spliceFrames, rate);
      if (this.eofGate) { this.gain!.gain.cancelScheduledValues(t(at.frame)); this.gain!.gain.setValueAtTime(0, t(newFinish)); }
      next.connect(inGain); inGain.connect(this.gain!);
      if (createdOut) { oldNode.disconnect(); rewired = true; oldNode.connect(outGain); outGain.connect(this.gain!); }
      next.start(t(at.frame), t(nativeFrame)); started = true;
      oldNode.stop(t(at.frame + spliceFrames));
    } catch (error) {
      // Roll back every native change; the old node keeps playing exactly as before.
      try { if (started) next!.stop(this.context.currentTime); } catch { /* disconnected below */ }
      try { next?.disconnect(); } catch { /* never connected */ }
      try { inGain?.disconnect(); } catch { /* never connected */ }
      if (rewired) { try { oldNode.disconnect(); oldNode.connect(this.gain!); } catch { /* preserve the scheduling error */ } }
      if (createdOut) { try { outGain?.disconnect(); } catch { /* never connected */ } }
      else if (outGain) { try { outGain.gain.cancelScheduledValues(t(at.frame)); } catch { /* preserve the scheduling error */ } }
      if (this.eofGate) {
        try { this.gain!.gain.cancelScheduledValues(t(at.frame)); this.gain!.gain.setValueAtTime(0, t(natural)); } catch { /* preserve the scheduling error */ }
      }
      throw error;
    }
    // Committed. The spliced-out node of the previous move has long finished: release it now.
    this.releaseSpent(false); this.loop = null; this.bend = null;
    oldNode.onended = () => { oldNode.disconnect(); };
    const newNode = next!;
    this.endWith(newNode);
    const carried = this.takeCarrier(oldNode);
    this.segment = {at: at.frame, end: at.frame + spliceFrames, native: nativeFrame,
      rollback: {oldNode, oldEnded, oldIn, outGain: outGain!, createdOut, finish, natural, previous: this.segment, carrier: carried}};
    this.segSpent = {nodes: [oldNode, ...(carried?.nodes ?? [])], gains: [outGain!, ...(carried?.gains ?? [])]};
    this.segIn = inGain; this.node = newNode;
    this.bases.push({clock: at.frame, native: nativeFrame});
    this.finishFrame = newFinish; this.naturalEndFrame = newFinish;
    this.options.mixer?.setLifetime(this.start!.at.frame, this.finishFrame);
  }

  /** Cancels the latest playhead move before it fires (at least one render quantum ahead). Returns false when too late. */
  cancelSegment(): boolean {
    const seg = this.segment;
    if (!seg || !this.clock || this.bases.at(-1)?.clock !== seg.at) return false;
    this.checkGeneration();
    if (this.clock.currentFrame + 128 >= seg.at || this.transitionFrame !== null) return false;
    const r = seg.rollback, rate = this.clock.sampleRate, next = this.node!;
    next.onended = null;
    try { next.stop(this.context.currentTime); } catch { /* disconnected below */ }
    next.disconnect(); this.segIn?.disconnect();
    if (r.createdOut) { r.oldNode.disconnect(); r.oldNode.connect(this.gain!); r.outGain.disconnect(); }
    else r.outGain.gain.cancelScheduledValues(seg.at / rate);
    r.oldNode.onended = r.oldEnded;
    // Web Audio applies the last stop(): the old node again plays to its own end.
    r.oldNode.stop(r.natural / rate);
    if (this.eofGate) { this.gain!.gain.cancelScheduledValues(seg.at / rate); this.gain!.gain.setValueAtTime(0, r.natural / rate); }
    this.node = r.oldNode; this.segIn = r.oldIn; this.segSpent = null; this.segment = r.previous;
    if (r.carrier) this.carrier = r.carrier;
    this.bases.pop();
    this.finishFrame = r.finish; this.naturalEndFrame = r.natural;
    this.options.mixer?.setLifetime(this.start!.at.frame, this.finishFrame);
    return true;
  }

  /** The node that now plays to the end of the song ends the voice when it ends. */
  private endWith(node: AudioBufferSourceNode): void {
    node.onended = () => {
      node.disconnect();
      if (this.node !== node || this.loopNode) return;
      if (this.phase !== 'released') this.phase = 'ended';
      this.gain?.disconnect(); this.levelNode?.disconnect();
      this.mixGraph?.release(); this.mixGraph = null;
      this.options.mixer?.releaseSource();
    };
  }
  /** Releases the nodes a finished move left behind (`stop` also stops them, for release()). */
  private releaseSpent(stop: boolean): void {
    const spent = this.segSpent; this.segSpent = null;
    if (!spent) return;
    for (const node of spent.nodes) {
      node.onended = null;
      if (stop) { try { node.stop(this.context.currentTime); } catch { /* already finished */ } }
      node.disconnect();
    }
    for (const gain of spent.gains) gain.disconnect();
  }
  /** The loop path still carrying `oldNode` (its exit), handed to the move that splices `oldNode` out. */
  private takeCarrier(oldNode: AudioBufferSourceNode): LoopCarrier | null {
    const carried = this.carrier && this.carrier.node === oldNode ? this.carrier : null;
    if (carried) this.carrier = null;
    return carried;
  }

  // -------------------------------------------------------------------------------------------
  // S22 increment 2b: slip loops / beat rolls (pre-rendered passage) and the live nudge bend
  // -------------------------------------------------------------------------------------------

  /**
   * Schedules a slip loop or beat roll: at `at` the playing node fades (equal-gain, over identical samples) into the
   * pre-rendered `passage` (which starts with the native samples from `startNative`), and at `exitAt` the passage
   * splices (equal-power) into the native recording at the shadow position `startNative + exitAt - at`, where the
   * song would have been had it never looped. Both splices are scheduled together on the audio clock, so a forgotten
   * loop always ends at `exitAt`; {@link retimeLoopExit} moves the exit earlier and {@link cancelLoop} withdraws the
   * loop before it engages. Junctions: (passage + exit) -> loop mix, and (old + loop mix) -> source gain.
   * Transactional: if any native call fails, everything is rolled back and the old node keeps playing unchanged.
   */
  scheduleLoop(at: ClockStamp, input: {readonly passage: AudioBuffer; readonly startNative: number; readonly exitAt: number; readonly spliceFrames: number}): void {
    this.checkStamp(at);
    const now = this.clock!.currentFrame, rate = this.clock!.sampleRate;
    const why = this.segmentReadiness(now);
    requireAudio(why === null, why ?? '');
    const {passage, startNative, exitAt, spliceFrames: splice} = input;
    const native = this.nativeRecording.buffer, exitNative = startNative + exitAt - at.frame;
    requireAudio(Number.isSafeInteger(splice) && splice > 0 && Number.isSafeInteger(exitAt) && Number.isSafeInteger(startNative), 'A loop needs whole frames.');
    requireAudio(at.frame >= now && this.playheadNative(at.frame) === startNative, 'A loop starts where the song is playing at its engage frame.');
    requireAudio(passage.sampleRate === rate && passage.numberOfChannels === native.numberOfChannels, 'The loop passage does not match the recording.');
    requireAudio(exitAt >= at.frame + 2 * splice && exitAt + splice <= at.frame + passage.length, 'The loop passage must cover the engage and exit splices.');
    requireAudio(exitNative >= 0 && exitNative + splice < native.length && exitAt + splice < this.finishFrame, 'The loop must end before the song ends.');
    const t = (frame: number): number => frame / rate;
    const oldNode = this.node!, oldEnded = oldNode.onended, oldIn = this.segIn;
    let pass: AudioBufferSourceNode | null = null, exitNode: AudioBufferSourceNode | null = null;
    let passIn: GainNode | null = null, exitIn: GainNode | null = null, loopMix: GainNode | null = null, outGain: GainNode | null = null;
    let createdOut = false, rewired = false, passStarted = false, exitStarted = false;
    try {
      pass = this.context.createBufferSource(); pass.buffer = passage;
      exitNode = this.context.createBufferSource(); exitNode.buffer = native;
      passIn = this.context.createGain(); passIn.gain.value = 0;
      exitIn = this.context.createGain(); exitIn.gain.value = 0;
      loopMix = this.context.createGain();
      if (oldIn) outGain = oldIn; else { outGain = this.context.createGain(); createdOut = true; }
      scheduleEqualGainSplice(outGain.gain, passIn.gain, at.frame, splice, rate);
      scheduleEqualPowerSplice(passIn.gain, exitIn.gain, exitAt, splice, rate);
      pass.connect(passIn); passIn.connect(loopMix); exitNode.connect(exitIn); exitIn.connect(loopMix);
      loopMix.connect(this.gain!);
      if (createdOut) { oldNode.disconnect(); rewired = true; oldNode.connect(outGain); outGain.connect(this.gain!); }
      pass.start(t(at.frame), 0); passStarted = true;
      exitNode.start(t(exitAt), t(exitNative)); exitStarted = true;
      pass.stop(t(exitAt + splice));
      oldNode.stop(t(at.frame + splice));
    } catch (error) {
      // Roll back every native change; the old node keeps playing exactly as before.
      try { if (passStarted) pass!.stop(this.context.currentTime); } catch { /* disconnected below */ }
      try { if (exitStarted) exitNode!.stop(this.context.currentTime); } catch { /* disconnected below */ }
      for (const n of [pass, exitNode, passIn, exitIn, loopMix]) { try { n?.disconnect(); } catch { /* never connected */ } }
      if (rewired) { try { oldNode.disconnect(); oldNode.connect(this.gain!); } catch { /* preserve the scheduling error */ } }
      if (createdOut) { try { outGain?.disconnect(); } catch { /* never connected */ } }
      else if (outGain) { try { outGain.gain.cancelScheduledValues(t(at.frame)); } catch { /* preserve the scheduling error */ } }
      throw error;
    }
    this.releaseSpent(false); this.bend = null;
    const carried = this.takeCarrier(oldNode);
    oldNode.onended = () => { oldNode.disconnect(); };
    pass!.onended = null;
    this.endWith(exitNode!);
    this.loop = {at: at.frame, engageEnd: at.frame + splice, startNative, exitAt, exitEnd: exitAt + splice, exitNative,
      passage: pass!, passIn: passIn!, loopMix: loopMix!, exitNode: exitNode!, exitIn: exitIn!, splice,
      rollback: {oldNode, oldEnded, oldIn, outGain: outGain!, createdOut, carrier: carried}};
    // The old path is released at the next move; the loop path still carries the exit node until it is spliced out.
    this.segSpent = {nodes: [oldNode, ...(carried?.nodes ?? [])], gains: [outGain!, ...(carried?.gains ?? [])]};
    this.carrier = {node: exitNode!, nodes: [pass!], gains: [passIn!, loopMix!]};
    this.segIn = exitIn; this.node = exitNode;
    // Both anchors lie on the shadow line: the transport keeps following the song as if it never looped.
    this.bases.push({clock: at.frame, native: startNative}, {clock: exitAt, native: exitNative});
  }

  /**
   * Moves the scheduled loop exit earlier to `at` (the loop's release), keeping the slip shadow: the new exit splices to
   * `startNative + at - engage`. The new exit is fully scheduled before the old one is withdrawn; if any native call
   * fails, everything is rolled back and the loop still exits at its original frame.
   */
  retimeLoopExit(at: ClockStamp): void {
    this.checkStamp(at);
    const loop = this.loop, now = this.clock!.currentFrame, rate = this.clock!.sampleRate;
    requireAudio(loop && this.bases.at(-1)?.clock === loop.exitAt, 'No loop is scheduled on this deck.');
    requireAudio(this.transitionFrame === null, 'A handover exit is scheduled on this deck.');
    requireAudio(now + 128 < loop.exitAt, 'Too late: the loop is already exiting.');
    requireAudio(Number.isSafeInteger(at.frame) && at.frame > loop.engageEnd && at.frame >= now && at.frame < loop.exitAt,
      'A release must fall after the engage splice and before the scheduled exit.');
    const t = (frame: number): number => frame / rate;
    const native = this.nativeRecording.buffer, exitNative = loop.startNative + at.frame - loop.at;
    const old = {node: loop.exitNode, gain: loop.exitIn, at: loop.exitAt};
    let exitNode: AudioBufferSourceNode | null = null, exitIn: GainNode | null = null, started = false;
    try {
      exitNode = this.context.createBufferSource(); exitNode.buffer = native;
      exitIn = this.context.createGain(); exitIn.gain.value = 0;
      loop.passIn.gain.cancelScheduledValues(t(at.frame));
      scheduleEqualPowerSplice(loop.passIn.gain, exitIn.gain, at.frame, loop.splice, rate);
      exitNode.connect(exitIn); exitIn.connect(loop.loopMix);
      exitNode.start(t(at.frame), t(exitNative)); started = true;
      loop.passage.stop(t(at.frame + loop.splice));
    } catch (error) {
      try { if (started) exitNode!.stop(this.context.currentTime); } catch { /* disconnected below */ }
      for (const n of [exitNode, exitIn]) { try { n?.disconnect(); } catch { /* never connected */ } }
      try {
        loop.passIn.gain.cancelScheduledValues(t(at.frame));
        scheduleEqualPowerOut(loop.passIn.gain, old.at, loop.splice, rate);
        loop.passage.stop(t(old.at + loop.splice));
      } catch { /* preserve the scheduling error */ }
      throw error;
    }
    old.node.onended = null;
    try { old.node.stop(this.context.currentTime); } catch { /* it had not started: never audible */ }
    old.node.disconnect(); old.gain.disconnect();
    this.endWith(exitNode!);
    loop.exitNode = exitNode!; loop.exitIn = exitIn!;
    loop.exitAt = at.frame; loop.exitEnd = at.frame + loop.splice; loop.exitNative = exitNative;
    if (this.carrier) this.carrier = {...this.carrier, node: exitNode!};
    this.segIn = exitIn; this.node = exitNode;
    this.bases.pop(); this.bases.push({clock: at.frame, native: exitNative});
  }

  /** Withdraws a loop before it engages (at least one render quantum ahead). Returns false when too late. */
  cancelLoop(): boolean {
    const loop = this.loop;
    if (!loop || !this.clock || this.bases.at(-1)?.clock !== loop.exitAt) return false;
    this.checkGeneration();
    if (this.clock.currentFrame + 128 >= loop.at || this.transitionFrame !== null) return false;
    const r = loop.rollback, rate = this.clock.sampleRate;
    for (const n of [loop.passage, loop.exitNode]) { n.onended = null; try { n.stop(this.context.currentTime); } catch { /* disconnected below */ } n.disconnect(); }
    loop.passIn.disconnect(); loop.exitIn.disconnect(); loop.loopMix.disconnect();
    if (r.createdOut) { r.oldNode.disconnect(); r.oldNode.connect(this.gain!); r.outGain.disconnect(); }
    else r.outGain.gain.cancelScheduledValues(loop.at / rate);
    r.oldNode.onended = r.oldEnded;
    // Web Audio applies the last stop(): the old node again plays to its own end.
    r.oldNode.stop(this.naturalEndFrame / rate);
    this.node = r.oldNode; this.segIn = r.oldIn; this.segSpent = null; this.loop = null;
    this.carrier = r.carrier ?? null;
    this.bases.pop(); this.bases.pop();
    return true;
  }

  /**
   * Live nudge: bends the playing node's speed by `offsetFrames / bendFrames` (at most 2%) from `at` for `bendFrames`,
   * then back to unity, so afterwards the song plays `offsetFrames` further along (positive) or behind (negative).
   * `at` and `bendFrames` are whole render quanta and the rate is a dyadic fraction, so the bend is exact on Web Audio's
   * k-rate playbackRate. Never a splice: the waveform stays continuous. Transactional like every move.
   */
  scheduleBend(at: ClockStamp, offsetFrames: number, bendFrames = liveBendFrames(offsetFrames)): void {
    this.checkStamp(at);
    const now = this.clock!.currentFrame, rate = this.clock!.sampleRate;
    const why = this.segmentReadiness(now);
    requireAudio(why === null, why ?? '');
    requireAudio(Number.isSafeInteger(offsetFrames) && offsetFrames !== 0 && Number.isSafeInteger(bendFrames) && bendFrames > 0 && bendFrames % 128 === 0
      && Math.abs(offsetFrames) / bendFrames <= LIVE_BEND_MAX_DEVIATION, 'A live nudge bends by at most 2% over whole render quanta.');
    requireAudio(at.frame % 128 === 0 && at.frame >= now, 'A live nudge starts on a render quantum boundary.');
    const end = at.frame + bendFrames, endNative = this.playheadNative(at.frame) + bendFrames + offsetFrames;
    const newFinish = this.finishFrame - offsetFrames, natural = this.naturalEndFrame;
    requireAudio(endNative > 0 && endNative < this.nativeRecording.buffer.length && end < newFinish, 'The live nudge must finish before the song ends.');
    const t = (frame: number): number => frame / rate, node = this.node!, speed = node.playbackRate;
    try {
      speed.setValueAtTime(1 + offsetFrames / bendFrames, t(at.frame));
      speed.setValueAtTime(1, t(end));
      if (this.eofGate) { this.gain!.gain.cancelScheduledValues(t(end)); this.gain!.gain.setValueAtTime(0, t(newFinish)); }
      node.stop(t(newFinish));
    } catch (error) {
      try { speed.cancelScheduledValues(t(at.frame)); } catch { /* preserve the scheduling error */ }
      try { if (this.eofGate) { this.gain!.gain.cancelScheduledValues(t(end)); this.gain!.gain.setValueAtTime(0, t(natural)); } } catch { /* preserve */ }
      try { node.stop(t(natural)); } catch { /* preserve the scheduling error */ }
      throw error;
    }
    this.releaseSpent(false); this.loop = null;
    this.bend = {at: at.frame, end, offset: offsetFrames};
    this.bases.push({clock: end, native: endNative});
    this.finishFrame = newFinish; this.naturalEndFrame = newFinish;
    this.options.mixer?.setLifetime(this.start!.at.frame, this.finishFrame);
  }

  private checkGeneration(): void {
    requireAudio(this.clock && this.clock.engineGeneration === this.generation && this.context.state !== 'closed',
      'Stale engine generation or closed context.');
  }
  private checkStamp(at: ClockStamp): void {
    this.checkGeneration();
    requireAudio(at.engineGeneration === this.generation, 'Stale engine generation.');
    requireAudio(Number.isSafeInteger(at.frame) && at.frame >= this.clock!.currentFrame,
      'Schedule at a valid future audio-clock frame.');
  }
}
