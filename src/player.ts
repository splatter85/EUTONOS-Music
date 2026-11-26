import {decodeRecording, decodeRecordings, type LoadedBrowserPack} from './browser-pack.js';
import {quartersToFrames} from './pack.js';
import type {ClockStamp, SourceStart} from './playable-source.js';
import type {AudioAsset, VersionRef} from './pack-types.js';
import {commitHybridHandoff, planHybridHandoff, type HybridBridge, type HybridBridgeExit,
  type HybridHandoffPlan} from './hybrid-handoff.js';
import type {ProceduralPlan} from './phrase-plan.js';
import {checkProceduralPlan, decodeProceduralSamples, ProceduralSource} from './procedural-source.js';
import {checkedRoute, planTransition, RecordedSource, requireAudio, WebAudioClock,
  cueFrame, liveBendFrames, type CheckedRoute, type DecodedRecording} from './web-audio.js';
import {isBeatmatchedRecipe, type AutomaticMixPlan, type LevelMatchPlan, type MixPlannerOptions, type MixRecipe} from './mix-planner.js';
import {bindEchoReturn, unbindEchoReturn} from './mix-automation.js';
import {setTransitionRecord} from './mix-transition.js';
import {tempoGapPolicy, type TransitionPlanRecord} from '../web/transition-policy.js';
import {defaultPriorSnapshot, descriptorOfCandidate, descriptorOfChoice, drawChance, learnedMenuWeights, learnedRanking, learningRecord,
  selectionFor, LEARNING_POLICY, type LearnedRanking, type LearningRecord, type PriorSnapshot, type SelectionKind} from '../web/engine-learning.js';
import {prepareBridgeOutgoing} from '../web/tempo-bridges.js';
import {browserMixPreparation, chooseSetTransition, MixAnalysisCache, prepareMixTransition,
  replanPreparedMix, renderSetBlend, gridAlignedAnalysis, transitionSignature, renderPlannedMix, prepareOutgoingLoop, nextBoundary, downbeatAt, setBarGrid, barAtOrAfter,
  layeredRecipeKey, SET_WAIT_LIMIT_BARS, type MixPreparationRuntime, type RouteFreeRecipe, type SetBarGrid, type HandoverStructure,
  type SetTransitionChoice, type SongAnalysisResult} from './mix-transition.js';
import {outputFrameAtSource, sourceFrameAtOutput, type TimePitchMapping} from './time-pitch.js';
import {eligibleForPlayback} from './pack.js';
import {SONG_ANALYSIS_WINDOW, type MixAnalysis} from './mix-analysis.js';
import {DeckMixer, type DeckId, type DeckControl, type ChannelControls, type ControlValue} from '../web/deck-mixer.js';
import {PlayerMaster, RACK_SOURCE_IDS, type RackStatus} from '../web/player-master.js';
import {beatDelayFrames, type LimiterLoader, type RackOwner, type RackResult, type RackSlot} from '../web/fx-rack.js';
import {barFrames as rackBarFrames} from '../web/fx-sources.js';
import {deckPositionAt, type DeckPositionInput, type DeckPosition} from '../web/deck-readout.js';
import {precheckLabel, PRECHECK_PROTOCOL, type PrecheckReport, type PrecheckRequest, type PrecheckRuntime} from '../web/mix-precheck-data.js';
import {buildSongDossier, identityOfAsset} from '../web/song-dossier.js';
import {generateCandidates, ENGINE_CANDIDATES_VERSION} from '../web/engine-candidates.js';
import {resolveDjSettings, settingsStamp, transitionSettingsOf, exploreWeight, type DjSettings, type EffectiveDjSettings, type SettingsStamp,
  type TransitionSettings} from '../web/dj-settings.js';
import {modelScore, familyOf, ENGINE_MODEL_VERSION} from '../web/engine-model.js';
import {buildTable, PairSearch, PAIR_SEARCH_VERSION, type CheckOutcome, type ScoredCandidate, type SearchProgress} from '../web/engine-search.js';
import {pickChecked, pickModelled, ENGINE_LADDER_VERSION, RUNG_TEXT, type LadderPick, type LadderRung, type LadderWindow} from '../web/engine-ladder.js';
import {DecisionJournal, ENGINE_RECORD_VERSION, PAIR_SEARCH_MODES, type EngineCandidateRecord, type EngineRecord, type JournalEntry,
  type PairSearchMode} from '../web/engine-journal.js';
import {isRackPerformAction, type DeckPerformAction, type PerformAction, type RackPerformAction} from './control.js';
import {BEATS_PER_BAR, GRID_SOURCE_LABELS, nudgeStepFrames, resolveTransportGrid, TransportMap, type BeatPosition, type DossierGridHint,
  type QuantizeUnit, type TransportGrid, type TransportGridSource} from '../web/transport-map.js';
import {gridOffsetLimitFrames} from '../web/hot-cues.js';
import {TRANSITION_PINS_POLICY, type PinLookup, type TransitionPin} from '../web/transition-pins.js';
import {LOOP_SEAM_SECONDS, loopAudibleNative, loopPassageProblem, renderLoopPassage, type LoopPassageSpec} from '../web/loop-render.js';
import {renderTeaserPassage, spanRms, teaserPassageProblem} from '../web/teaser-render.js';
import {engineOpportunities, type EngineOpportunities} from '../web/engine-hooks.js';
import {harmonicCompatibility, type TonalKey} from './mix-planner.js';
import {dossierKey} from '../web/engine-model.js';
import type {IntentExecution, TeaserAction} from '../web/perform-intents.js';

/** S22 increment 2b: a native frame snapped to the nearest beat or bar line ('none' keeps it). */
function snapNative(map: TransportMap, native: number, snap: 'beat' | 'bar' | 'none'): number {
  if (snap === 'none') return native;
  const step = snap === 'bar' ? BEATS_PER_BAR : 1;
  return Math.max(0, Math.round(map.nativeAtBeat(Math.round(map.beatIndexAt(native) / step) * step)));
}
/** S22 increment 2b: the first audio-clock frame at or after `earliest` on a grid line every `stepBeats` beats. */
function gridLineAtOrAfter(map: TransportMap, earliest: number, stepBeats: number): number {
  let line = Math.ceil(map.beatIndexAt(map.sourceAt(earliest)) / stepBeats - 1e-9) * stepBeats;
  for (;;) {
    const at = map.clockAt(Math.round(map.nativeAtBeat(line)));
    if (at >= earliest) return at;
    line += stepBeats;
  }
}

export type PlayerState = 'idle' | 'loading' | 'scheduled' | 'playing' | 'paused' | 'ended' | 'closed';
/** S05 diagnostics. The phase comes from the audio clock, not from measured device output. */
export interface HybridSnapshot {
  readonly policy: VersionRef;
  readonly bridge: HybridBridge;
  readonly phase: 'scheduled' | 'lead-in' | 'bridge' | 'tail' | 'complete';
  readonly fromExit: ClockStamp;
  readonly bridgeFull: ClockStamp;
  readonly toStart: ClockStamp;
  readonly end: ClockStamp;
}
/** S21: Next waits at most this long for whole-song B analysis, then uses a bounded non-cut fallback. */
export const SET_SONG_ANALYSIS_DEADLINE_MS = 6000;
/** S21: candidates tried per handover request before the transition is refused. */
/**
 * Part B: 10 (was 5) so the echo reset (at up to two bars) and each dissolve length are pre-checked before the
 * gated clean cut.
 */
export const SET_CANDIDATE_ATTEMPTS = 10;
export interface MixSnapshot {
  readonly phase: 'preparing' | 'scheduled' | 'prelude' | 'mixing' | 'complete' | 'fallback' | 'unavailable';
  readonly reason: string;
  /** Experimental offline model of this selected DJ plan, not listening or manual-control qualification. */
  readonly precheck?: PrecheckReport;
  /** S21: the scheduled clean cut was reached only after measured pre-check FAILs; its own PASS is not a plain pass. */
  readonly fallbackAfterFailedPrecheck?: {readonly failedChecks: number; readonly last: string};
  /** Earliest committed audible mix effect, which may precede B's entry. */
  readonly earliestEffect?: ClockStamp;
  readonly summary: null | {
    /** S18 adds the route-free fallbacks, which never time-stretch B. */
    readonly recipe: MixRecipe | RouteFreeRecipe;
    readonly fromBpm: number; readonly toBpm: number; readonly tempoRatio: number;
    readonly pitchSemitones: number; readonly confidence: number; readonly processor: string;
    readonly fromExitFrame: number; readonly toEntryFrame: number; readonly processedEntryFrame: number;
    readonly outputFrames: number; readonly returnToOriginalTempo: boolean;
    /** Set blend: original B offset and owner-clock join, scheduled with the entry source. */
    readonly nativeJoin?: {readonly sourceFrame: number; readonly outputFrame: number; readonly at: ClockStamp};
    readonly levelMatch?: LevelMatchPlan;
    readonly entryDelayFrames?: number;
    readonly nativeRate?: AutomaticMixPlan['nativeRate'];
    readonly loopExtension?: AutomaticMixPlan['loopExtension'];
    readonly fromHash: string; readonly toHash: string;
    /** S18 set mode only. Bars count from 1 in the outgoing song's grid. */
    readonly set?: SetMixDetail;
  };
}
/** S18: what the set DJ chose and why, for display and receipts. Plan data, not listening evidence. */
export interface SetMixDetail {
  /** S21: the versioned, replayable plan record of exactly this handover (ratings attach to it). */
  readonly transition?: TransitionPlanRecord;
  /** S21 readout: choreography description, B entry and the policy's reasons. */
  readonly choreography?: string;
  readonly entry?: {readonly seconds: number; readonly fraction: number; readonly rank: number | null};
  readonly why?: readonly string[];
  /** Part B: mix-structure@1 position of the exit and entry (heuristic section labels). */
  readonly structure?: HandoverStructure;
  readonly fromId: string; readonly toId: string;
  readonly exitBar: number; readonly boundaryBar: number;
  readonly boundaryBars: number; readonly anchor: SetBoundary['anchor'];
  readonly fromGrid: SetBarGrid['source']; readonly toGrid: SetBarGrid['source'];
  /** B's own BPM divided by A's: the tempo change at the handover (B ends at its own tempo). */
  readonly tempoChange: number;
  readonly notes: readonly string[];
}
/**
 * S18 set boundary. `song` counts bars from the outgoing song's first downbeat (phrase-aligned
 * Next); `entry` counts from where that song entered the set (Auto every N bars).
 */
export interface SetBoundary {
  readonly bars: 1 | 2 | 4 | 8 | 16 | 32 | 64;
  readonly anchor: 'song' | 'entry';
}
export const SET_BOUNDARY_BARS = [1, 2, 4, 8, 16, 32, 64] as const;
export interface PlayerSnapshot {
  readonly state: PlayerState;
  readonly requested: string | null;
  readonly now: readonly string[];
  readonly next: string | null;
  readonly transition: 'none' | 'scheduled' | 'mixing' | 'complete';
  readonly transitionInSeconds: number | null;
  readonly voices: readonly {readonly source: VersionRef; readonly start: ClockStamp; readonly endFrame: number}[];
  readonly transitionAt: ClockStamp | null;
  readonly transitionEnd: ClockStamp | null;
  readonly handoff: HybridSnapshot | null;
  readonly mix: MixSnapshot | null;
  readonly elapsedSeconds: number;
  readonly durationSeconds: number;
  readonly currentFrame: number;
  readonly sampleRate: number;
  readonly engineGeneration: number;
  readonly contextState: string;
  readonly muted: boolean;
  readonly volume: number;
  /** S22 increment 1 (set mode): requested / prepared / audible deck transport state. */
  readonly performance: PerformanceSnapshot;
}

/** S22 increment 1: one prepared (scheduled, not yet audible) playhead move. */
export interface PreparedMove {
  /** S22 increment 2b adds 'cue' (hot cue trigger), 'loop' (slip loop), 'roll' (beat roll) and 'live-nudge'. */
  readonly side: DeckId; readonly kind: 'jump' | 'cue' | 'loop' | 'roll' | 'live-nudge' | 'teaser'; readonly assetId: string;
  /** Audio-clock frame where the new playhead starts and the 10 ms splice begins (a live nudge: where the bend starts). */
  readonly atFrame: number; readonly spliceEndFrame: number;
  /** Native output-rate frames: what would have played at `atFrame`, and what plays instead (a loop: its start). */
  readonly fromNative: number; readonly toNative: number;
  /** Jump size; a loop's or roll's repetition length in beats; 0 for a cue or live nudge. */
  readonly beats: number; readonly quantize: QuantizeUnit; readonly gridSource: TransportGridSource;
  /** S22 increment 2b: the hot cue slot (0-7) a cue trigger plays. */
  readonly slot?: number;
  /** S22 increment 2b: a loop's or roll's scheduled exit (auto-exit cap, or the release) and the shadow it lands on. */
  readonly exitFrame?: number; readonly exitNative?: number; readonly capBeats?: number; readonly released?: boolean;
  /** S22 increment 2b: a live nudge's offset in output frames (positive: later in the song). */
  readonly offsetFrames?: number;
  /** S22 increment 2b: a loop's or roll's repetition length in output frames (may be fractional). */
  readonly periodFrames?: number;
  /** EMF-S24: a teaser's incoming song, its first native frame (a downbeat) and the linear gain it plays at (at most 1). */
  readonly teaser?: {readonly assetId: string; readonly incomingNative: number; readonly gain: number};
}
/** EMF-S24: a teaser plays the incoming song at native speed, so its tempo must be within 2% of the playing song. */
export const TEASER_TEMPO_TOLERANCE = 0.02;
/** EMF-S24: the baked equal-power crossfade into the incoming song after the engage splice. */
export const TEASER_FADE_SECONDS = 0.03;
/** EMF-S24: the minimum key compatibility (mix-planner harmonicCompatibility) when both keys are known. */
export const TEASER_MIN_KEY_SCORE = 0.85;
/** EMF-S24: the playing deck as the autonomous performer reads it (graph clock and the song's own seconds). */
export interface PerformerClock {
  readonly frame: number; readonly sampleRate: number; readonly side: DeckId; readonly assetId: string;
  /** The next bar line at least 100 ms ahead (where a bar-quantized effect would start), and its song seconds. */
  readonly nextBarFrame: number; readonly nextBarSeconds: number;
  readonly barSeconds: number; readonly songSeconds: number;
  readonly measured: boolean;
}
/** EMF-S24: read-only structure of the playing song and a likely next song (engine-hooks@1), for the performer. */
export interface PerformerView {
  readonly fromAssetId: string; readonly toAssetId: string; readonly sampleRate: number;
  readonly opportunities: EngineOpportunities;
}
/** S22 increment 2b: an engaged slip loop or beat roll, as audible now. */
export interface ActiveLoop {
  readonly kind: 'loop' | 'roll'; readonly beats: number;
  /** Native frame where every repetition starts, and the native frame the loop plays now. */
  readonly startNative: number; readonly audibleNative: number;
  /** Where the song would be had it never looped (the exit lands here). */
  readonly shadowNative: number;
  readonly exitFrame: number; readonly exitNative: number; readonly released: boolean;
}
/** S22 increment 2b: the minimal hot cue store the player reads and writes (web/hot-cue-store.ts implements it). */
export interface PlayerCueStore {
  get(sha256: string): {readonly slots: readonly {readonly slot: number; readonly frame: number}[]} | undefined;
  setCue(sha256: string, slot: number, edit: {readonly frame: number; readonly snap: 'beat' | 'bar' | 'none'; readonly gridSource: 'measured' | 'requested'}): Promise<unknown>;
  clearCue(sha256: string, slot: number): Promise<unknown>;
}
/** S22 increment 2b caps: a slip loop auto-exits after 8 bars (and at most 32 s), a beat roll after 1 bar. */
export const LOOP_CAP_BEATS = 32;
export const LOOP_CAP_SECONDS = 32;
export const ROLL_CAP_BEATS = 4;
/** S22 increment 2b: live nudge step and bound (output frames = round(seconds * rate)); never persisted. */
export const LIVE_NUDGE_STEP_SECONDS = 0.005;
export const LIVE_NUDGE_LIMIT_SECONDS = 0.05;
export interface PerformRequested {
  readonly action: PerformAction;
  readonly status: 'prepared' | 'applied' | 'cancelled' | 'refused';
  readonly reason: string;
}
export interface AudibleDeckTransport {
  readonly side: DeckId; readonly assetId: string;
  /** Native output-rate frame playing now. */
  readonly nativeFrame: number;
  /** Beat position on the deck's grid (nudge included). */
  readonly beat: BeatPosition;
  readonly gridSource: TransportGridSource; readonly gridLabel: string;
  /** The per-song grid nudge in the audio FILE's own frames (as the hot cue store keeps it), and in milliseconds. */
  readonly gridOffsetFileFrames: number; readonly gridOffsetMs: number;
  /** Null when a beat jump can be scheduled now, else why not. */
  readonly notReady: string | null;
  readonly lastMove: PreparedMove | null;
  /** S22 increment 2b: the engaged loop or roll (null when none is audible). */
  readonly loop: ActiveLoop | null;
  /** S22 increment 2b: the deck's live nudge offset in milliseconds (memory only, never saved). */
  readonly liveNudgeMs: number;
}
/** S22 increment 3b: one effect the rack has scheduled (prepared until `atFrame`, audible until `endFrame`). */
export interface FxMove {
  readonly kind: 'echo-throw' | 'reverb-throw' | 'riser' | 'impact'; readonly side: DeckId;
  readonly slot: RackSlot; readonly owner: RackOwner;
  /** Audio-clock frames: the effect starts at atFrame, its sends are closed by closeFrame and nothing remains after endFrame. */
  readonly atFrame: number; readonly closeFrame: number; readonly endFrame: number;
  /** The tempo (from the deck's grid at atFrame) the effect is synced to, and the grid it came from. */
  readonly bpm: number; readonly gridSource: TransportGridSource;
  readonly quantize: 'beat' | 'bar';
  /** Throw length in beats, echo delay in beats, riser length in bars, seed of a generated one-shot. */
  readonly beats?: number; readonly delayBeats?: number; readonly bars?: number; readonly seed?: number;
}
/** S22 increment 3b: the effect rack and master true-peak limiter. */
export interface RackSnapshot {
  /** 'active': the limiter and rack are in the path; 'disabled': dry path (worklet missing or failed); 'loading': not yet inserted. */
  readonly status: RackStatus;
  readonly limiter: 'active' | 'disabled' | 'loading';
  readonly disabledReason: string | null;
  readonly fxOff: boolean;
  readonly ceilingDbtp: -1;
  /** Constant limiter delay shared by both decks, every effect and the stream tap (0 when bypassed). Audible readouts subtract it. */
  readonly latencyFrames: number;
  readonly owners: Readonly<Record<RackSlot, RackOwner>>;
  readonly busyUntil: Readonly<Partial<Record<RackSlot, number>>>;
  readonly prepared: readonly FxMove[];
  readonly audible: readonly FxMove[];
}
/** Requested, prepared and audible performance state, kept distinct. */
export interface PerformanceSnapshot {
  readonly requested: PerformRequested | null;
  readonly prepared: readonly PreparedMove[];
  readonly audible: readonly AudibleDeckTransport[];
  /** S22 increment 3b: the effect rack (null outside set mode). */
  readonly rack: RackSnapshot | null;
}
/** S22 increment 3b: optional set-player wiring (tests inject a limiter loader). */
export interface PlayerPerformanceOptions {
  readonly loadLimiter?: LimiterLoader;
  readonly rackLoadTimeoutMs?: number;
}
export interface PerformResult {
  readonly status: PerformRequested['status'];
  readonly reason: string;
  readonly move?: PreparedMove;
  /** S22 increment 3b: the effect the rack scheduled. */
  readonly fx?: FxMove;
}

export interface DeckView {
  readonly side: DeckId; readonly assetId: string | null; readonly title: string;
  readonly positionSeconds: number; readonly durationSeconds: number; readonly bpm: number | null;
  readonly grid: 'measured' | 'requested'; readonly speed: number; readonly pitchSemitones: number;
  readonly pitchMode: DeckPosition['pitchMode']; readonly live: boolean; readonly controls: ChannelControls;
}
export interface DeckSnapshot {readonly a: DeckView; readonly b: DeckView; readonly crossfader: ControlValue;}

interface Voice {
  source: RecordedSource | ProceduralSource; start: SourceStart;
  /** S18 set voices: the original asset, the buffer frame at `start` and, if processed, its time map. */
  set?: {readonly asset: AudioAsset; readonly deck: DeckId; readonly offset: number; readonly mapping: TimePitchMapping | null;
    readonly bpm?: number; readonly grid?: 'measured' | 'requested'; readonly motion?: DeckPositionInput['motion'];
    readonly sourceStartFrame?: number; readonly nativeJoin?: {readonly sourceFrame: number; readonly outputFrame: number}};
}
type Selection = 'a' | 'b' | ProceduralPlan | {readonly assetId: string};
type ChosenSet = Exclude<SetTransitionChoice, {kind: 'unavailable'}>;
interface PreparedSet {
  plan: ChosenSet['plan']; incoming: DecodedRecording;
  entryFrame: number; mapping: TimePitchMapping | null; processor: string;
  sourceStartFrame?: number; nativeJoin?: {sourceFrame: number; outputFrame: number};
}
/** Pair search: one checked plan with everything Next needs to schedule it without rendering again. */
interface KeptPlan {readonly choice: ChosenSet; readonly prepared: PreparedSet; readonly loopBuffer?: AudioBuffer; readonly report: PrecheckReport}
/** Pair search job for (playing voice, next song). */
interface PairJob {
  readonly targetId: string; readonly voice: Voice; readonly fromId: string; readonly abort: AbortController;
  phase: 'analysing' | 'searching' | 'done' | 'failed' | 'halted';
  reason: string;
  search: PairSearch<KeptPlan> | null;
  ctx: null | {readonly analysisA: MixAnalysis; readonly analysisB: MixAnalysis; readonly toAsset: AudioAsset;
    readonly toRecording: DecodedRecording; readonly gridA: SetBarGrid; readonly generated: number};
}
export interface PairSearchReadiness {
  readonly mode: PairSearchMode; readonly targetId: string | null;
  readonly phase: 'idle' | PairJob['phase'];
  readonly progress: SearchProgress | null;
  readonly text: string;
}
const nowMs = (): number => typeof performance !== 'undefined' ? performance.now() : Date.now();
const candidateRecord = (c: ScoredCandidate, terms = false): EngineCandidateRecord => ({key: c.spec.key.slice(0, 120), model: c.model.score,
  final: c.final, status: c.status, ...(terms ? {terms: {...c.model.terms}} : {})});
const isProcedural = (selection: Selection): selection is ProceduralPlan =>
  typeof selection === 'object' && !('assetId' in selection);

/** Thin A/B transport owner. S03 supplies the DJ/control-contract integration. */
export class SmallPlayer {
  readonly clock: WebAudioClock;
  /** S18: true for a set pack with no authored route; only set methods are available. */
  readonly routeFree: boolean;
  private readonly authored: CheckedRoute | null;
  /** S18 lazily decoded native songs: at most the selected next song is retained here. */
  private readonly setDecoded = new Map<string, Promise<DecodedRecording>>();
  private readonly output: GainNode;
  private readonly deckMixer: DeckMixer | null;
  /** S22 increment 3b: set mode's paired decks, preMaster, effect rack and true-peak limiter ahead of `output`. */
  private readonly master: PlayerMaster | null;
  private streamTap: MediaStreamAudioDestinationNode | null = null;
  private decoded: Promise<DecodedRecording[]> | null = null;
  private decodedPalette: Promise<DecodedRecording[]> | null = null;
  private paletteBinding: string | null = null;
  private voices: Voice[] = [];
  /** The committed transition window: direct crossfade or hybrid handoff. */
  private plan: {readonly at: ClockStamp; readonly end: ClockStamp} | null = null;
  private hybrid: HybridHandoffPlan | null = null;
  private mix: MixSnapshot | null = null;
  private mixAbort: AbortController | null = null;
  private state: PlayerState = 'idle';
  private operation = 0;
  private transitionOperation = 0;
  private wantsRunning = false;
  private selected: Selection | null = null;
  private volume = 0.65;
  private muted = false;
  private readonly stateChanged = () => this.onContextState();

  constructor(readonly context: AudioContext, private readonly loaded: LoadedBrowserPack,
    routeId: string | null, private readonly mixRuntime: MixPreparationRuntime = browserMixPreparation,
    readonly analyses: MixAnalysisCache & {observe?(recording: DecodedRecording): void} = new MixAnalysisCache(),
    private readonly mixPrecheck: PrecheckRuntime | null = null, performanceOptions: PlayerPerformanceOptions = {}) {
    this.routeFree = routeId === null;
    this.authored = routeId === null ? null : checkedRoute(loaded.pack, routeId, loaded.allowFixtures, loaded.allowUnreviewed);
    if (this.routeFree) {
      requireAudio(loaded.pack.assets.filter(a => a.source_kind === 'recording').length >= 2,
        'A set needs at least two recordings.');
    }
    this.clock = new WebAudioClock(context);
    this.output = context.createGain();
    this.output.gain.value = 0;
    this.output.connect(context.destination);
    this.master = this.routeFree ? new PlayerMaster(context, this.output, {
      ...(performanceOptions.loadLimiter ? {loadLimiter: performanceOptions.loadLimiter} : {}),
      ...(performanceOptions.rackLoadTimeoutMs !== undefined ? {loadTimeoutMs: performanceOptions.rackLoadTimeoutMs} : {})}) : null;
    this.deckMixer = this.master?.decks ?? null;
    context.addEventListener('statechange', this.stateChanged);
  }

  /** The authored A/B pair. A set player has none and refuses pair-only operations. */
  get pair(): CheckedRoute {
    requireAudio(this.authored, 'This set has no authored pair; use the set methods.');
    return this.authored;
  }

  /** Call directly from a user gesture: resume is issued before the first await. */
  play(selection: 'a' | 'b', ownership: Promise<void> = Promise.resolve()): Promise<void> {
    requireAudio(!this.routeFree, 'This set has no authored pair; use playAsset.');
    return this.playSelection(selection, ownership);
  }

  /** S18: start one set song from its entry cue. Call directly from a user gesture. */
  playAsset(assetId: string, ownership: Promise<void> = Promise.resolve()): Promise<void> {
    requireAudio(this.routeFree, 'playAsset needs a set pack.');
    return this.playSelection({assetId}, ownership);
  }

  /** S04 source audition through this same transport. S05 bridges use scheduleHybrid. */
  playProcedural(plan: ProceduralPlan, ownership: Promise<void> = Promise.resolve()): Promise<void> {
    return this.playSelection(plan, ownership);
  }

  private async playSelection(selection: Selection, ownership: Promise<void>): Promise<void> {
    requireAudio(this.state !== 'closed' && this.context.state !== 'closed', 'Player is closed. Reload the page.');
    this.cancelVoices();
    const operation = ++this.operation;
    this.selected = selection;
    this.state = 'loading';
    this.wantsRunning = true;
    this.setOutput(false);
    try {
      const readiness = Promise.all([this.context.resume(), ownership]);
      // A synchronous plan refusal must still observe late resume/ownership failures.
      void readiness.catch(() => undefined);
      let decoding: Promise<DecodedRecording[]>;
      if (typeof selection === 'object' && 'assetId' in selection) {
        decoding = this.decodeSetSong(selection.assetId).then(recording => [recording]);
      } else if (isProcedural(selection)) {
        checkProceduralPlan(this.loaded, selection);
        const binding = JSON.stringify(selection.samples);
        requireAudio(this.paletteBinding === null || this.paletteBinding === binding,
          'The sampler palette changed. Reload before preparing a different palette.');
        this.paletteBinding = binding;
        this.decodedPalette ??= decodeProceduralSamples(this.loaded, this.context, selection).catch(error => {
          this.decodedPalette = null;
          throw error;
        });
        decoding = this.decodedPalette;
      } else {
        this.decoded ??= decodeRecordings(this.loaded, this.context).catch(error => {
          this.decoded = null;
          throw error;
        });
        decoding = this.decoded;
      }
      // S22 increment 3b: a set song starts only once the rack (or its dry bypass) is in the path, never mid-song.
      const [recordings] = await Promise.all([decoding, readiness, this.master?.ready]);
      if (operation !== this.operation) return;
      requireAudio(this.context.state === 'running' && this.wantsRunning, 'Audio could not start. Press Play again.');
      let source: RecordedSource | ProceduralSource;
      let entryCueId: string;
      let set: Voice['set'];
      if (typeof selection === 'object' && 'assetId' in selection) {
        const recording = recordings[0]!, deck: DeckId = 'a';
        source = new RecordedSource(this.context, recording, this.deckMixer![deck].input,
          {allowFixtures: this.loaded.allowFixtures, allowUnreviewed: !!this.loaded.allowUnreviewed, mixer: this.deckMixer![deck].createOwner()});
        const entry = recording.asset.cues.find(c => c.kind === 'entry');
        requireAudio(entry, 'Recording has no entry cue.');
        entryCueId = entry.id;
        set = {asset: recording.asset, deck, offset: cueFrame(recording.asset, entry.id, 'entry', this.clock.sampleRate), mapping: null};
        this.retainSetSongs([]);
      } else if (isProcedural(selection)) {
        source = new ProceduralSource(this.context, selection, recordings, this.output,
          {allowFixtures: this.loaded.allowFixtures});
        entryCueId = 'entry';
      } else {
        const asset = selection === 'a' ? this.pair.from : this.pair.to;
        const recording = recordings.find(r => r.asset.id === asset.id && r.asset.revision === asset.revision);
        requireAudio(recording, 'The requested recording is not prepared.');
        const fadeOutFrames = quartersToFrames(this.pair.route.overlap_quarters, this.pair.from.timing!.bpm, this.clock.sampleRate);
        source = new RecordedSource(this.context, recording, this.output,
          {allowFixtures: this.loaded.allowFixtures, allowUnreviewed: !!this.loaded.allowUnreviewed, fadeOutFrames});
        const entry = asset.cues.find(c => c.kind === 'entry');
        requireAudio(entry, 'Recording has no entry cue.');
        entryCueId = entry.id;
      }
      await source.prepare(this.clock);
      if (operation !== this.operation) { source.release(); return; }
      const start: SourceStart = {at: this.clock.stamp(this.clock.currentFrame + this.leadFrames), entryCueId};
      try { source.scheduleStart(start); }
      catch (error) { source.release(); throw error; }
      this.voices = [{source, start, ...(set ? {set} : {})}];
      this.state = 'scheduled';
      this.setOutput(true);
    } catch (error) {
      if (operation !== this.operation) return;
      this.stop();
      throw error;
    }
  }

  async scheduleAB(): Promise<void> {
    requireAudio(this.selected === 'a' && this.voices.length === 1 && !this.plan,
      'Play A first. Only one A → B transition can be scheduled.');
    const from = this.voices[0]!;
    const operation = this.operation;
    const transitionOperation = this.transitionOperation;
    // Check before preparation, then check again immediately before committing.
    planTransition(this.loaded.pack, this.pair.route.id, from.start, this.clock, this.loaded.allowFixtures, this.leadFrames, this.loaded.allowUnreviewed);
    const recordings = await this.decoded!;
    if (operation !== this.operation || transitionOperation !== this.transitionOperation) return;
    const recording = recordings.find(r => r.asset.id === this.pair.to.id && r.asset.revision === this.pair.to.revision)!;
    const overlapFrames = quartersToFrames(this.pair.route.overlap_quarters, this.pair.from.timing!.bpm, this.clock.sampleRate);
    const incoming = new RecordedSource(this.context, recording, this.output,
      {allowFixtures: this.loaded.allowFixtures, allowUnreviewed: !!this.loaded.allowUnreviewed, fadeInFrames: overlapFrames});
    await incoming.prepare(this.clock);
    if (operation !== this.operation || transitionOperation !== this.transitionOperation) { incoming.release(); return; }
    if (this.plan) { incoming.release(); throw new Error('The A → B transition is already scheduled.'); }
    try {
      const plan = planTransition(this.loaded.pack, this.pair.route.id, from.start, this.clock,
        this.loaded.allowFixtures, this.leadFrames, this.loaded.allowUnreviewed);
      const start: SourceStart = {at: plan.at, entryCueId: plan.route.entry_cue};
      incoming.scheduleStart(start);
      // Both calls use absolute times on the same context; no callback starts B.
      from.source.transitionOut(plan.route.exit_cue, plan.at);
      this.voices.push({source: incoming, start});
      this.plan = plan;
    } catch (error) {
      incoming.release();
      // A failed late plan leaves the unchanged A playing. If A was altered,
      // its transitionOut succeeded and the nonthrowing assignments above finish.
      throw error;
    }
  }

  /**
   * S05: A → procedural bridge → B on the same clock and output. Everything is checked,
   * prepared and committed in absolute frames before A's exit; nothing starts later by timer.
   */
  async scheduleHybrid(bridge: ProceduralPlan, exit: HybridBridgeExit = 'phrase'): Promise<void> {
    requireAudio(this.selected === 'a' && this.voices.length === 1 && !this.plan,
      'Play A first. Only one A → B transition can be scheduled.');
    const from = this.voices[0]!;
    requireAudio(from.source instanceof RecordedSource, 'A hybrid handoff starts from recording A.');
    const outgoing = from.source;
    const operation = this.operation;
    const transitionOperation = this.transitionOperation;
    // Check before preparation, then check again immediately before committing.
    checkProceduralPlan(this.loaded, bridge);
    const checked = planHybridHandoff(this.loaded.pack, this.pair.route.id, bridge, exit, from.start, this.clock,
      this.loaded.allowFixtures, this.leadFrames);
    const binding = JSON.stringify(bridge.samples);
    requireAudio(this.paletteBinding === null || this.paletteBinding === binding,
      'The sampler palette changed. Reload before preparing a different palette.');
    this.paletteBinding = binding;
    this.decodedPalette ??= decodeProceduralSamples(this.loaded, this.context, bridge).catch(error => {
      this.decodedPalette = null;
      throw error;
    });
    const [recordings, samples] = await Promise.all([this.decoded!, this.decodedPalette]);
    if (operation !== this.operation || transitionOperation !== this.transitionOperation) return;
    const recording = recordings.find(r => r.asset.id === this.pair.to.id && r.asset.revision === this.pair.to.revision)!;
    const bridgeSource = new ProceduralSource(this.context, bridge, samples, this.output,
      {allowFixtures: this.loaded.allowFixtures, leadIn: checked.leadIn});
    const incoming = new RecordedSource(this.context, recording, this.output, {allowFixtures: this.loaded.allowFixtures, allowUnreviewed: !!this.loaded.allowUnreviewed});
    const releaseBoth = (): void => { bridgeSource.release(); incoming.release(); };
    try { await Promise.all([bridgeSource.prepare(this.clock), incoming.prepare(this.clock)]); }
    catch (error) { releaseBoth(); throw error; }
    if (operation !== this.operation || transitionOperation !== this.transitionOperation) { releaseBoth(); return; }
    if (this.plan) { releaseBoth(); throw new Error('The A → B transition is already scheduled.'); }
    try {
      // A late commit is refused, never shifted to a later boundary.
      const plan = planHybridHandoff(this.loaded.pack, this.pair.route.id, bridge, exit, from.start, this.clock,
        this.loaded.allowFixtures, this.leadFrames);
      commitHybridHandoff(plan, outgoing, bridgeSource, incoming);
      this.voices.push({source: bridgeSource, start: {at: plan.fromExit, entryCueId: 'entry'}},
        {source: incoming, start: {at: plan.toStart, entryCueId: plan.route.entry_cue}});
      this.plan = {at: plan.fromExit, end: plan.end};
      this.hybrid = plan;
    } catch (error) {
      // The commit changes A last, so a refusal leaves the unchanged A playing.
      releaseBoth();
      throw error;
    }
  }

  /** Opt-in analysis/preparation. No source is offered or scheduled before B is ready. */
  async scheduleMix(options: MixPlannerOptions = {}): Promise<void> {
    options = {...options};
    requireAudio(this.selected === 'a' && this.voices.length === 1 && !this.plan,
      'Play A first. Only one A -> B transition can be scheduled.');
    const from = this.voices[0]!;
    requireAudio(from.source instanceof RecordedSource, 'A mix starts from recording A.');
    const outgoing = from.source, operation = this.operation, transitionOperation = this.transitionOperation;
    const controller = new AbortController();
    this.mixAbort?.abort(); this.mixAbort = controller;
    this.mix = {phase: 'preparing', reason: 'Analyzing and preparing B; no transition is scheduled.', summary: null};
    const current = () => operation === this.operation && transitionOperation === this.transitionOperation &&
      !controller.signal.aborted && this.selected === 'a' && this.voices[0] === from;
    let incoming: RecordedSource | null = null;
    const useAuthoredFallback = async (reason: string): Promise<void> => {
      if (!current()) return;
      this.mix = {phase: 'fallback', reason: `Authored crossfade: ${reason}`, summary: null};
      try {
        await this.scheduleAB();
        if (current() && !this.plan) this.mix = null;
      } catch (error) {
        if (current()) this.mix = {phase: 'unavailable', summary: null,
          reason: `${reason} Authored fallback unavailable: ${error instanceof Error ? error.message : String(error)}`};
        // An unavailable mix is a reported outcome; A and the DJ's queued intent remain intact.
      }
    };
    try {
      const recordings = await this.decoded!;
      if (!current()) return;
      const to = recordings.find(r => r.asset.id === this.pair.to.id && r.asset.revision === this.pair.to.revision);
      requireAudio(to, 'The incoming recording is not decoded.');
      const entry = cueFrame(this.pair.from, from.start.entryCueId, 'entry', this.clock.sampleRate);
      requireAudio(options.minimumFromFrame === undefined || Number.isSafeInteger(options.minimumFromFrame) &&
        options.minimumFromFrame >= 0, 'Invalid requested minimum mix frame.');
      // A bounded two-second preparation allowance is an engineering policy, not a latency promise.
      const earliest = Math.max(entry, this.clock.currentFrame - from.start.at.frame + entry +
        this.leadFrames + 2 * this.clock.sampleRate, options.minimumFromFrame ?? 0);
      const ready = await prepareMixTransition(this.context, outgoing.recording, to,
        {...options, minimumFromFrame: earliest, fromLevelGain: outgoing.levelGain}, controller.signal, this.mixRuntime);
      if (!current()) return;
      if (ready.kind === 'fallback') { await useAuthoredFallback(ready.reason); return; }
      const loopBuffer = await prepareOutgoingLoop(this.context, outgoing.nativeRecording, ready.plan, outgoing.levelGain, controller.signal, this.mixRuntime);
      if (!current()) return;
      incoming = new RecordedSource(this.context, ready.incoming, this.output,
        {allowFixtures: this.loaded.allowFixtures, allowUnreviewed: !!this.loaded.allowUnreviewed, levelGain: ready.plan.levelMatch?.toGain ?? 1});
      await incoming.prepare(this.clock);
      if (!current()) { incoming.release(); incoming = null; return; }
      requireAudio(!this.plan, 'A transition already owns the next boundary.');
      let plan = ready.plan;
      let at = this.clock.stamp(from.start.at.frame + plan.fromExitFrame - entry + (plan.entryDelayFrames ?? 0));
      if (at.frame - (plan.entryDelayFrames ?? 0) - plan.preRollFrames < this.clock.currentFrame + this.leadFrames) {
        requireAudio(!plan.loopExtension && !plan.outgoingStretch, 'Finite loop or outgoing tempo ramp missed its prepared native anchor; preserve A.');
        const later = replanPreparedMix(ready, Math.max(earliest,
          this.clock.currentFrame + this.leadFrames - from.start.at.frame + entry));
        requireAudio(later.kind === 'mix',
          'Prepared mix missed its exact audio-clock deadline; no later analyzed cue is available.');
        plan = later;
        at = this.clock.stamp(from.start.at.frame + plan.fromExitFrame - entry + (plan.entryDelayFrames ?? 0));
      }
      requireAudio(at.frame - (plan.entryDelayFrames ?? 0) - plan.preRollFrames >= this.clock.currentFrame + this.leadFrames,
        'Prepared mix missed its exact audio-clock deadline.');
      const effect = this.clock.stamp(at.frame - (plan.entryDelayFrames ?? 0) - plan.preRollFrames);
      const end = this.clock.stamp(at.frame + plan.overlapFrames);
      requireAudio(plan.fromExitFrame + plan.overlapFrames <= outgoing.recording.buffer.length &&
        ready.entryFrame + plan.overlapFrames <= ready.incoming.buffer.length,
      'Prepared mix sources do not cover the complete tail.');
      // The identity is unique to this live commit; native destinations never enter plan data.
      const outgoingAutomation = structuredClone(plan.automation.outgoing);
      incoming.scheduleMixStart(at, ready.entryFrame, plan.automation.incoming);
      // Outgoing A changes last. A refusal releases all prepared B effects before fallback.
      try {
        if (outgoingAutomation.echo) bindEchoReturn(outgoingAutomation, this.output);
        outgoing.transitionMixOut(effect, plan.fromExitFrame - plan.preRollFrames, outgoingAutomation,
          {...(plan.nativeRate ? {rate: plan.nativeRate.outgoing} : {}), ...(loopBuffer ? {loopBuffer} : {})});
      } finally { unbindEchoReturn(outgoingAutomation); }
      this.voices.push({source: incoming, start: {at, entryCueId: 'mix-entry'}});
      this.plan = {at, end};
      this.mix = {phase: 'scheduled', earliestEffect: effect,
        reason: 'B is ready; the selected recipe is scheduled on the owner clock. Listening and candidate evaluation are untested.',
        summary: {recipe: plan.recipe, fromBpm: plan.fromBpm, toBpm: plan.toBpm, tempoRatio: plan.tempoRatio,
          pitchSemitones: plan.pitchSemitones, confidence: plan.confidence,
          processor: ready.processed.processor, fromExitFrame: plan.fromExitFrame,
          toEntryFrame: plan.toEntryFrame, processedEntryFrame: ready.entryFrame,
          outputFrames: ready.incoming.buffer.length, returnToOriginalTempo: plan.returnToOriginalTempo,
          ...(plan.levelMatch ? {levelMatch: plan.levelMatch} : {}),
          ...(plan.entryDelayFrames ? {entryDelayFrames: plan.entryDelayFrames} : {}),
          ...(plan.nativeRate ? {nativeRate: plan.nativeRate} : {}), ...(plan.loopExtension ? {loopExtension: plan.loopExtension} : {}),
          fromHash: this.pair.from.file.sha256, toHash: this.pair.to.file.sha256}};
      incoming = null; // ownership transferred to this.voices
    } catch (error) {
      incoming?.release(); incoming = null;
      if (current() && !this.plan && this.mix?.phase !== 'unavailable') {
        await useAuthoredFallback(error instanceof Error ? error.message : String(error));
      } else if (current()) throw error;
    } finally {
      if (this.mixAbort === controller) this.mixAbort = null;
    }
  }

  /** Invalidate only an in-flight transition preparation; retain committed audio. */
  cancelTransitionPreparation(): void { ++this.transitionOperation; this.abortMixPreparation(); }

  /** Cancel preparation or a future A → B, without changing playback ownership. */
  cancelPendingTransition(): boolean {
    if (this.plan && this.clock.currentFrame >= this.plan.at.frame) return false;
    if (this.plan && !this.voices[0]!.source.cancelTransition()) return false;
    ++this.transitionOperation;
    this.abortMixPreparation();
    if (this.plan) {
      for (const voice of this.voices.slice(1)) voice.source.release();
      this.voices = this.voices.slice(0, 1);
      const retained = this.voices[0];
      if (retained?.set) { const {motion: _cancelledMotion, ...set} = retained.set; retained.set = set; }
      this.plan = null;
      this.hybrid = null;
      this.mix = null;
    }
    return true;
  }

  async pause(): Promise<void> {
    if (this.state === 'closed') return;
    ++this.operation; // invalidates an in-flight decode/start or transition preparation
    this.abortMixPreparation();
    this.wantsRunning = false;
    this.state = this.selected ? 'paused' : 'idle';
    this.setOutput(false); // listener control is immediate, never cue-quantized
    if (this.context.state !== 'closed') await this.context.suspend();
  }

  async resume(ownership: Promise<void> = Promise.resolve()): Promise<void> {
    requireAudio(this.state !== 'closed', 'Player is closed. Reload the page.');
    if (!this.voices.length) {
      const selection = this.selected ?? (this.routeFree ? null : 'a');
      requireAudio(selection, 'Choose a set song first.');
      await this.playSelection(selection, ownership);
      return;
    }
    const operation = ++this.operation;
    this.abortMixPreparation();
    this.wantsRunning = true;
    this.state = 'loading';
    try {
      // Existing voices already unlocked this context on their initial gesture.
      // Keep their frozen timeline intact until ownership is admitted.
      await ownership;
      if (operation !== this.operation) return;
      await this.context.resume();
      if (operation !== this.operation) return;
      requireAudio(this.context.state === 'running', 'Audio is suspended. Press Resume again.');
      this.state = 'playing';
      this.setOutput(true);
    } catch (error) {
      if (operation !== this.operation) return;
      this.wantsRunning = false;
      this.state = 'paused';
      this.setOutput(false);
      // A failed external ownership gate must not leave a silent timeline running.
      if (this.context.state !== 'closed') await this.context.suspend().catch(() => undefined);
      throw error;
    }
  }

  stop(): void {
    if (this.state === 'closed') return;
    ++this.operation;
    this.wantsRunning = false;
    this.setOutput(false);
    this.cancelVoices();
    this.selected = null;
    this.state = 'idle';
    if (this.context.state !== 'closed') void this.context.suspend().catch(() => undefined);
  }

  setVolume(value: number): void {
    requireAudio(Number.isFinite(value) && value >= 0 && value <= 1, 'Volume must be between 0 and 1.');
    this.volume = value;
    this.setOutput(this.wantsRunning && this.context.state === 'running' && this.state !== 'loading');
  }
  setMuted(value: boolean): void {
    this.muted = value;
    this.setOutput(this.wantsRunning && this.context.state === 'running' && this.state !== 'loading');
  }

  snapshot(): PlayerSnapshot {
    if (this.routeFree) this.settleCompletedTransition();
    const frame = this.clock.currentFrame;
    const first = this.voices[0];
    const last = this.voices.at(-1);
    if (first && this.state !== 'loading' && this.state !== 'closed') {
      if (frame >= last!.source.endFrame && this.state !== 'ended') {
        this.state = 'ended';
        this.wantsRunning = false;
        this.setOutput(false);
        if (this.context.state !== 'closed') void this.context.suspend().catch(() => undefined);
      } else if (this.wantsRunning && this.context.state === 'running') {
        this.state = frame < first.start.at.frame ? 'scheduled' : 'playing';
      }
    }
    const now = this.voices.filter(v => frame >= v.start.at.frame && frame < v.source.endFrame)
      .map(v => v.source.reference.id);
    const pending = this.voices.find(v => frame < v.start.at.frame);
    const transition = !this.plan ? 'none' : frame < this.plan.at.frame ? 'scheduled' :
      frame < this.plan.end.frame ? 'mixing' : 'complete';
    const duration = first && last ? (last.source.endFrame - first.start.at.frame) / this.clock.sampleRate : 0;
    const hybrid = this.hybrid;
    const handoff: HybridSnapshot | null = hybrid ? {policy: {...hybrid.policy}, bridge: structuredClone(hybrid.bridge),
      phase: frame < hybrid.fromExit.frame ? 'scheduled' : frame < hybrid.bridgeFull.frame ? 'lead-in'
        : frame < hybrid.toStart.frame ? 'bridge' : frame < hybrid.end.frame ? 'tail' : 'complete',
      fromExit: {...hybrid.fromExit}, bridgeFull: {...hybrid.bridgeFull}, toStart: {...hybrid.toStart},
      end: {...hybrid.end}} : null;
    return {state: this.state, requested: this.requestedId(),
      now, next: pending?.source.reference.id ?? null, transition,
      transitionInSeconds: this.plan ? Math.max(0, (this.plan.at.frame - frame) / this.clock.sampleRate) : null,
      voices: this.voices.map(voice => ({source: {...voice.source.reference}, start: {...voice.start.at}, endFrame: voice.source.endFrame})),
      transitionAt: this.plan ? {...this.plan.at} : null,
      transitionEnd: this.plan ? {...this.plan.end} : null,
      handoff, mix: this.mix ? {...this.mix, phase: this.mix.summary && this.plan
        ? frame < this.plan.at.frame ? this.mix.earliestEffect && frame >= this.mix.earliestEffect.frame ? 'prelude' : 'scheduled' : frame < this.plan.end.frame ? 'mixing' : 'complete'
        : this.mix.phase, summary: this.mix.summary ? {...this.mix.summary} : null} : null,
      elapsedSeconds: first ? Math.max(0, Math.min(duration, (frame - first.start.at.frame) / this.clock.sampleRate)) : 0,
      durationSeconds: duration, currentFrame: frame, sampleRate: this.clock.sampleRate,
      engineGeneration: this.clock.engineGeneration, contextState: this.context.state,
      muted: this.muted, volume: this.volume, performance: this.performanceSnapshot(frame)};
  }

  /**
   * S17 phone streaming: an observational extra connection from the single master output
   * into a MediaStream. The output → destination path is unchanged, so the tap cannot
   * alter what the PC plays; repeated calls return the same stream.
   */
  createStreamTap(): MediaStream {
    requireAudio(this.state !== 'closed' && this.context.state !== 'closed', 'Player is closed. Reload the page.');
    if (!this.streamTap) {
      const tap = this.context.createMediaStreamDestination();
      this.output.connect(tap);
      this.streamTap = tap;
    }
    return this.streamTap.stream;
  }

  /** Removes only the S17 tap connection; safe to call when no tap exists. */
  releaseStreamTap(): void {
    const tap = this.streamTap;
    if (!tap) return;
    this.streamTap = null;
    try { this.output.disconnect(tap); } catch { /* already disconnected by dispose */ }
    for (const track of tap.stream.getTracks()) track.stop();
  }

  async dispose(): Promise<void> {
    if (this.state === 'closed') return;
    this.stop();
    this.state = 'closed';
    this.context.removeEventListener('statechange', this.stateChanged);
    this.releaseStreamTap();
    this.master?.release();
    this.output.disconnect();
    this.decodedPalette = null;
    this.decoded = null;
    this.setDecoded.clear();
    if (this.context.state !== 'closed') await this.context.close();
  }

  // ---------------------------------------------------------------------------------------
  // S18 set mode
  // ---------------------------------------------------------------------------------------

  /** S20 controls use this same owner; transport and source lifetime remain independent. */
  setDeckControl(side: DeckId, control: DeckControl, value: number): void { this.requireDeck(side).take(control, value); }
  returnDeckControl(side: DeckId, control: DeckControl): void { this.requireDeck(side).giveBack(control); }
  setCrossfader(value: number): void { this.requireDeck('a'); this.deckMixer!.setCrossfader(value); }
  returnCrossfader(): void { this.requireDeck('a'); this.deckMixer!.returnCrossfader(); }
  copyDeckWaveform(side: DeckId, target: Float32Array<ArrayBuffer>): void { this.requireDeck(side).waveform(target); }
  private requireDeck(side: DeckId) {
    requireAudio(this.deckMixer && (side === 'a' || side === 'b') && this.state !== 'closed' && this.context.state !== 'closed', 'A deck control needs an open set player.');
    return this.deckMixer[side];
  }
  deckSnapshot(): DeckSnapshot | null {
    if (!this.deckMixer) return null;
    const snap = this.snapshot(), active = this.voices.filter(v => v.set && snap.currentFrame >= v.start.at.frame && snap.currentFrame < v.source.endFrame).map(v => v.set!.deck);
    const controls = this.deckMixer.snapshot(active);
    const view = (side: DeckId): DeckView => {
      const voice = this.voices.find(v => v.set?.deck === side), set = voice?.set;
      if (!voice || !set || !(voice.source instanceof RecordedSource)) return {side, assetId: null, title: 'Deck ' + side.toUpperCase(),
        positionSeconds: 0, durationSeconds: 0, bpm: null, grid: 'requested', speed: 1, pitchSemitones: 0,
        pitchMode: 'original', live: false, controls: controls[side]};
      // S22: after a playhead move the deck plays native PCM at unity from the latest anchor at or before now.
      // S22 increment 3b: the position heard now left the deck one limiter delay ago.
      const heard = Math.max(voice.start.at.frame, snap.currentFrame - this.outputLatencyFrames);
      const base = [...voice.source.segmentBases].reverse().find(b => b.clock <= heard);
      const nativeFrames = voice.source.nativeRecording.buffer.length;
      const pos = base ? deckPositionAt({frame: heard, start: base.clock, offset: base.native, nativeFrames, mapping: null, entryRate: null,
        ...(set.motion ? {motion: set.motion} : {})}) : deckPositionAt({frame: heard, start: voice.start.at.frame, offset: set.offset,
        nativeFrames, mapping: set.mapping, entryRate: voice.source.nativeRate,
        ...(set.sourceStartFrame !== undefined ? {sourceStartFrame: set.sourceStartFrame} : {}),
        ...(set.nativeJoin ? {nativeJoin: set.nativeJoin} : {}), ...(set.motion ? {motion: set.motion} : {})});
      return {side, assetId: set.asset.id, title: set.asset.title, positionSeconds: pos.sourceFrame / snap.sampleRate,
        durationSeconds: set.asset.file.frames / set.asset.file.sample_rate, bpm: (set.bpm ?? set.asset.timing!.bpm) * pos.speed,
        grid: set.grid ?? 'requested', speed: pos.speed, pitchSemitones: pos.pitchSemitones, pitchMode: pos.pitchMode,
        live: snap.state === 'playing' && active.includes(side), controls: controls[side]};
    };
    return {a: view('a'), b: view('b'), crossfader: controls.crossfader};
  }

  // ---------------------------------------------------------------------------------------
  // S22 increment 1: shared transport map, quantized beat jump and grid nudge (manual only)
  // ---------------------------------------------------------------------------------------
  private readonly perfMoves = new Map<DeckId, PreparedMove>();
  private readonly perfLast = new Map<DeckId, PreparedMove>();
  private perfRequested: PerformRequested | null = null;
  private readonly dossierGrids = new Map<string, DossierGridHint>();
  private readonly gridOffsets = new Map<string, number>();
  private readonly gridCache = new Map<string, {analysis: MixAnalysis | null; dossier: DossierGridHint | undefined; offset: number; grid: TransportGrid}>();

  /** A measured dossier grid for one song (by file SHA-256); null removes it. Used when no settled analysis exists. */
  setDossierGrid(sha256: string, hint: DossierGridHint | null): void {
    if (hint) this.dossierGrids.set(sha256, {bpm: hint.bpm, downbeatSeconds: [...hint.downbeatSeconds]});
    else this.dossierGrids.delete(sha256);
  }
  /** The per-song grid nudge in the audio FILE's own frames (as the hot cue store keeps it). */
  setGridOffset(sha256: string, fileFrames: number): void {
    requireAudio(Number.isSafeInteger(fileFrames), 'A grid nudge uses whole frames.');
    if (fileFrames === 0) this.gridOffsets.delete(sha256); else this.gridOffsets.set(sha256, fileFrames);
  }
  gridOffsetOf(sha256: string): number { return this.gridOffsets.get(sha256) ?? 0; }

  private deckVoice(side: DeckId): (Voice & {source: RecordedSource; set: NonNullable<Voice['set']>}) | null {
    const voice = this.voices.find(v => v.set?.deck === side);
    return voice && voice.set && voice.source instanceof RecordedSource ? voice as Voice & {source: RecordedSource; set: NonNullable<Voice['set']>} : null;
  }
  /** Grid order: settled merged analysis > measured dossier grid > requested; nudge applied. Cached per song. */
  private gridFor(asset: AudioAsset): TransportGrid {
    const rate = this.clock.sampleRate, sha = asset.file.sha256;
    const analysis = this.analyses.settledSong(asset, rate), dossier = this.dossierGrids.get(sha), offset = this.gridOffsetOf(sha);
    const cached = this.gridCache.get(asset.id);
    if (cached && cached.analysis === analysis && cached.dossier === dossier && cached.offset === offset) return cached.grid;
    const grid = resolveTransportGrid({asset, sampleRate: rate, analysis, dossier: dossier ?? null, offsetFileFrames: offset});
    this.gridCache.set(asset.id, {analysis, dossier, offset, grid});
    return grid;
  }

  /**
   * Why a beat jump cannot be scheduled on `side` now, or null when it can: a playing set deck whose song plays
   * native PCM at unity with a settled entry, no exit and no splice in progress. `ignoreExit` reports readiness as
   * if a not-yet-audible handover exit were cancelled first (the DJ's re-plan path).
   */
  performanceReady(side: DeckId, ignoreExit = false): string | null {
    if (!this.routeFree || !this.deckMixer) return 'Beat jump needs a set.';
    const voice = this.deckVoice(side);
    if (!voice) return `Deck ${side.toUpperCase()} has no song.`;
    if (!this.wantsRunning || this.state === 'loading' || this.context.state !== 'running') return 'Playback is not running.';
    return voice.source.segmentReadiness(this.clock.currentFrame, ignoreExit);
  }

  /** The transport map of one deck anchored at the current audio-clock frame, or null when nothing plays there. */
  transport(side: DeckId): TransportMap | null {
    const voice = this.deckVoice(side), now = this.clock.currentFrame;
    if (!this.routeFree || !voice || now < voice.start.at.frame || now >= voice.source.endFrame) return null;
    let native: number;
    try { native = voice.source.playheadNative(now); } catch { return null; }
    return new TransportMap({sampleRate: this.clock.sampleRate, nativeFrames: voice.source.nativeRecording.buffer.length,
      base: {clockFrame: now, nativeFrame: native}, grid: this.gridFor(voice.set.asset)});
  }

  // S22 increment 2b: slip loops / rolls (prepared until they engage, then audible until their exit splice ends),
  // the per-deck live nudge (memory only, never saved) and the hot cue store.
  private readonly perfLoops = new Map<DeckId, PreparedMove>();
  private readonly liveOffsets = new Map<DeckId, {readonly assetId: string; readonly frames: number}>();
  private cueStore: PlayerCueStore | null = null;
  /** S22 increment 2b: the hot cue store that cue set / trigger / clear read and write (null refuses hot cues). */
  setHotCueStore(store: PlayerCueStore | null): void { this.cueStore = store; }
  get hotCueStore(): PlayerCueStore | null { return this.cueStore; }
  /** S22 increment 2b: the live nudge of a deck's current song in output frames (0 once the song has left the deck). */
  liveNudgeFrames(side: DeckId): number {
    const voice = this.deckVoice(side), entry = this.liveOffsets.get(side);
    if (!entry) return 0;
    if (!voice || voice.set.asset.id !== entry.assetId) { this.liveOffsets.delete(side); return 0; }
    return entry.frames;
  }

  /**
   * One manual performance action on the audio clock (no timers). A jump moves the playhead by whole beats at the
   * next beat/bar (or 100 ms ahead with quantize off) through a transactional 10 ms equal-power splice; cancel
   * withdraws a prepared move before it fires; nudge shifts the song's grid by 5 ms (max +-50 ms). Increment 2b:
   * cue set/clear edit the hot cue store (no audio change); cue trigger jumps to a stored cue through the same splice;
   * loop/roll schedule a slip loop or beat roll whose exit lands where the song would have been (auto-exit 8 bars /
   * 1 bar); release brings the exit forward to the next quantized line; live nudge bends the playback speed briefly
   * (max 2%) to move the deck 5 ms (max +-50 ms, memory only). A refusal changes nothing. `dryRun` reports what would
   * happen without scheduling. `ignorePending` is the DJ's re-plan path: it checks readiness as if a not-yet-audible
   * handover were cancelled first.
   */
  perform(action: PerformAction, options: {readonly dryRun?: boolean; readonly ignorePending?: boolean} = {}): PerformResult {
    if (this.routeFree) this.settleCompletedTransition();
    this.retirePerformedMoves();
    const result = (status: PerformResult['status'], reason: string, move?: PreparedMove): PerformResult => {
      if (!options.dryRun) this.perfRequested = {action: structuredClone(action), status, reason};
      return move ? {status, reason, move} : {status, reason};
    };
    // S22 increment 3b: rack effects never move a playhead; a manual action leases its slot ('you').
    if (isRackPerformAction(action)) return this.performRack(action, 'you', options.dryRun === true, (status, reason, fx) => {
      if (!options.dryRun) this.perfRequested = {action: structuredClone(action), status, reason};
      return fx ? {status, reason, fx} : {status, reason};
    });
    return this.performDeck(action, options, result);
  }

  // ---------------------------------------------------------------------------------------
  // S22 increment 3b: beat-synced effect rack and master true-peak limiter
  // ---------------------------------------------------------------------------------------
  private readonly fxMoves: FxMove[] = [];

  /** The rack's limiter delay shared by every path right now (0 outside set mode, while loading or when bypassed). */
  get outputLatencyFrames(): number { return this.master?.latencyFrames ?? 0; }

  /**
   * Increment 4 engine surface (stub, not wired to any automation): the same effect requested as the DJ ('dj' owner).
   * The rack refuses it as `manual-owned` while a manual action leases that slot. It never records a requested action.
   */
  engineEffect(action: Exclude<RackPerformAction, {kind: 'fx-off' | 'fx-on'}>): PerformResult {
    return this.performRack(action, 'dj', false, (status, reason, fx) => fx ? {status, reason, fx} : {status, reason});
  }

  /**
   * S22 increment 4: withdraw a DJ-requested effect before it is heard (at least one render quantum before its start on the
   * graph clock). A manual effect is never withdrawn here (`manual-owned`). Nothing audible changes.
   */
  cancelEngineEffect(slot: RackSlot): PerformResult {
    const rack = this.master?.rack;
    if (!this.routeFree || !rack) return {status: 'refused', reason: 'rack-disabled: the effect rack is not active.'};
    this.retireFx();
    const done = rack.cancel(slot, 'dj');
    if (done.status === 'refused') return {status: 'refused', reason: `${done.reason}: ${done.detail}`};
    const at = this.fxMoves.findIndex(move => move.slot === slot && move.owner === 'dj' && move.atFrame === done.atFrame);
    const fx = at >= 0 ? this.fxMoves.splice(at, 1)[0] : undefined;
    return fx ? {status: 'cancelled', reason: `The DJ's ${slot} effect was withdrawn before it started.`, fx}
      : {status: 'cancelled', reason: `The DJ's ${slot} effect was withdrawn before it started.`};
  }

  // ---------------------------------------------------------------------------------------
  // EMF-S24: autonomous performer support. Nothing here runs unless the S24 performer (booth setting on) asks.
  // ---------------------------------------------------------------------------------------
  private performerWarm: {readonly fromAssetId: string; readonly assetId: string; readonly recording: DecodedRecording;
    readonly analysis: MixAnalysis; readonly keys: {readonly from: TonalKey | null; readonly to: TonalKey | null}} | null = null;

  /** The only playing set deck, or null while both (or neither) play. */
  private soloDeck(): {readonly side: DeckId; readonly voice: Voice & {source: RecordedSource; set: NonNullable<Voice['set']>}} | null {
    const a = this.deckVoice('a'), b = this.deckVoice('b');
    return a && !b ? {side: 'a', voice: a} : b && !a ? {side: 'b', voice: b} : null;
  }

  /** EMF-S24: the handover state an engine intent sees (conservative: any plan counts as scheduled). */
  handoverState(): 'none' | 'preparing' | 'scheduled' | 'audible' {
    if (this.deckVoice('a') && this.deckVoice('b')) return 'audible';
    if (this.plan !== null) return 'scheduled';
    if (this.mixAbort !== null) return 'preparing';
    return 'none';
  }

  /** EMF-S24: who holds each deck's playhead (`you`: a manual move prepared or playing; `dj`: a teaser). */
  moveOwners(): Record<DeckId, 'none' | 'you' | 'dj'> {
    this.retirePerformedMoves();
    const of = (side: DeckId): 'none' | 'you' | 'dj' => {
      const loop = this.perfLoops.get(side);
      if (this.perfMoves.has(side) || (loop && loop.kind !== 'teaser')) return 'you';
      return loop ? 'dj' : 'none';
    };
    return {a: of('a'), b: of('b')};
  }

  /** EMF-S24: the playing deck's next bar line for the performer, or null unless exactly one set deck plays. */
  performerClock(): PerformerClock | null {
    if (!this.routeFree) return null;
    const solo = this.soloDeck(), map = solo ? this.transport(solo.side) : null;
    if (!solo || !map) return null;
    const now = this.clock.currentFrame, rate = this.clock.sampleRate, next = map.nextQuantum(now, 'bar');
    return {frame: now, sampleRate: rate, side: solo.side, assetId: solo.voice.set.asset.id, nextBarFrame: next,
      nextBarSeconds: map.sourceAt(next) / rate, barSeconds: map.barFrames / rate, songSeconds: map.nativeFrames / rate, measured: map.grid.measured};
  }

  /**
   * EMF-S24: decode and analyze a likely next song (as `warmSetSong` does: only that song is retained) and return the
   * engine's read-only structure for the playing song and it. The decoded song is kept for a later teaser. Null when one
   * deck is not playing alone, the playing song changed meanwhile, or either analysis failed.
   */
  async performerOpportunities(toId: string): Promise<PerformerView | null> {
    if (!this.routeFree) return null;
    const solo = this.soloDeck();
    if (!solo || solo.voice.set.asset.id === toId) return null;
    const fromAsset = solo.voice.set.asset, fromRecording = solo.voice.source.nativeRecording;
    const [fromResult, toResult] = await Promise.all([this.analyses.analyzeSong(fromRecording, this.mixRuntime), this.warmSetSong(toId)]);
    if (!fromResult.ok || !toResult.ok) return null;
    const recording = await this.decodeSetSong(toId), rate = this.clock.sampleRate;
    const now = this.soloDeck();
    if (!now || now.voice.set.asset.id !== fromAsset.id || recording.buffer.sampleRate !== rate || recording.processed
      || fromRecording.buffer.sampleRate !== rate) return null;
    const side = (asset: AudioAsset, analysis: MixAnalysis, frames: number) => ({grid: setBarGrid(asset, analysis, rate), frames,
      dossier: buildSongDossier(analysis, {identity: identityOfAsset(asset), channels: asset.file.channels === 1 ? 1 : 2, analysisMs: 0, at: '1970-01-01T00:00:00.000Z'})});
    const from = side(fromAsset, fromResult.analysis, fromRecording.buffer.length), to = side(recording.asset, toResult.analysis, recording.buffer.length);
    let earliest = 0;
    try { earliest = now.voice.source.playheadNative(this.clock.currentFrame); } catch { earliest = 0; }
    const opportunities = engineOpportunities({from, to, sampleRate: rate, earliestFrame: Math.max(0, earliest)});
    this.performerWarm = {fromAssetId: fromAsset.id, assetId: toId, recording, analysis: toResult.analysis,
      keys: {from: dossierKey(from.dossier), to: dossierKey(to.dossier)}};
    return {fromAssetId: fromAsset.id, toAssetId: toId, sampleRate: rate, opportunities};
  }

  /**
   * EMF-S24: a teaser cue (DJ-owned, executed only through the S22 intent gate). On the playing deck's next bar line the
   * song splices into a pre-rendered passage of the incoming song's section (level-matched, never louder than the playing
   * song there, at most `gainDb`), for `beats` beats, then splices back to the shadow position: exactly where the song would
   * have been. It uses the slip-loop path (`RecordedSource.scheduleLoop`), so the engage is an equal-gain splice over
   * identical samples, the incoming song enters through a baked equal-power crossfade and the exit is an equal-power
   * splice. Refused while the other deck plays, any handover is prepared or scheduled, a manual move owns the deck, either
   * grid is not measured, the tempi differ by more than 2% or the keys clash. A refusal changes nothing.
   */
  engineTeaser(action: TeaserAction): IntentExecution {
    const refuse = (reason: string): IntentExecution => ({status: 'refused', reason});
    if (!this.routeFree || !this.deckMixer) return refuse('rack: teasers need a set.');
    this.settleCompletedTransition();
    this.retirePerformedMoves();
    const side = action.side, voice = this.deckVoice(side);
    if (!voice) return refuse(`rack: deck ${side.toUpperCase()} has no song.`);
    if (this.deckVoice(side === 'a' ? 'b' : 'a')) return refuse('busy: both decks are playing; a teaser never overlaps a handover.');
    if (this.plan !== null || this.mixAbort !== null) return refuse('busy: a handover is being prepared or is scheduled.');
    const own = this.perfMoves.get(side) ?? this.perfLoops.get(side);
    if (own) return refuse(own.kind === 'teaser' ? 'busy: a teaser is already prepared on this deck.' : 'manual-owned: a manual playhead move is prepared or playing on this deck.');
    const why = this.performanceReady(side);
    if (why) return refuse(`rack: ${why}`);
    const warm = this.performerWarm, asset = voice.set.asset;
    if (!warm || warm.assetId !== action.assetId || warm.fromAssetId !== asset.id) return refuse('rack: the incoming song is not decoded for this pair yet.');
    const map = this.transport(side);
    if (!map) return refuse('rack: the deck has no playhead.');
    if (!map.grid.measured) return refuse('no-measured-grid: the playing song has no measured grid.');
    const rate = this.clock.sampleRate, incoming = warm.recording.buffer;
    if (incoming.sampleRate !== rate || warm.recording.processed) return refuse('rack: the incoming song does not match the output rate.');
    const bGrid = setBarGrid(warm.recording.asset, warm.analysis, rate), aBpm = map.grid.bars.bpm;
    if (bGrid.source !== 'measured') return refuse('no-measured-grid: the incoming song has no measured grid.');
    if (Math.abs(bGrid.bpm / aBpm - 1) > TEASER_TEMPO_TOLERANCE) {
      return refuse(`rack: the incoming tempo (${bGrid.bpm.toFixed(1)} BPM) is more than 2% from ${aBpm.toFixed(1)} BPM; a teaser plays at native speed.`);
    }
    if (warm.keys.from && warm.keys.to && harmonicCompatibility(warm.keys.from, warm.keys.to).score < TEASER_MIN_KEY_SCORE) {
      return refuse('rack: the keys clash; a teaser needs the same, relative or an adjacent key.');
    }
    const now = this.clock.currentFrame, at = map.nextQuantum(now, 'bar'), startNative = map.sourceAt(at);
    const startBeat = map.beatIndexAt(startNative);
    const length = Math.round(map.nativeAtBeat(startBeat + action.beats) - map.nativeAtBeat(startBeat));
    const splice = map.spliceFrames, fade = Math.round(TEASER_FADE_SECONDS * rate);
    if (length < 2 * splice + fade) return refuse('rack: the teaser is too short for its splices.');
    const exitAt = at + length, shadow = startNative + length;
    if (shadow > map.nativeFrames - Math.ceil(map.barFrames)) return refuse('rack: not enough song left (at least one bar must follow a teaser).');
    if (exitAt + splice >= voice.source.endFrame) return refuse('rack: the song ends before the teaser could finish.');
    const incomingStart = downbeatAt(bGrid, barAtOrAfter(bGrid, Math.round(action.startSeconds * rate)));
    const native = voice.source.nativeRecording.buffer;
    const channelsOf = (buffer: AudioBuffer) => Array.from({length: buffer.numberOfChannels}, (_, i) => buffer.getChannelData(i));
    const aChannels = channelsOf(native), bChannels = channelsOf(incoming);
    const aRms = spanRms(aChannels, startNative, length), bRms = spanRms(bChannels, incomingStart, length);
    if (!(bRms > 1e-5) || !(aRms > 1e-5)) return refuse('rack: one of the songs is silent there; a teaser needs both playing.');
    const gain = Math.min(10 ** (action.gainDb / 20), aRms / bRms, 1);
    const spec = {startNative, incomingStart, frames: length + splice + 1, spliceFrames: splice, fadeFrames: fade, gain};
    const problem = teaserPassageProblem(spec, native.length, incoming.length);
    if (problem) return refuse(`rack: ${problem}`);
    try {
      const rendered = renderTeaserPassage(aChannels, bChannels, spec);
      const passage = this.context.createBuffer(native.numberOfChannels, spec.frames, rate);
      rendered.forEach((data, i) => passage.copyToChannel(data as Float32Array<ArrayBuffer>, i));
      voice.source.scheduleLoop(this.clock.stamp(at), {passage, startNative, exitAt, spliceFrames: splice});
    } catch (error) {
      return refuse(`rack: ${error instanceof Error ? error.message : String(error)} The song keeps playing unchanged.`);
    }
    const move: PreparedMove = {side, kind: 'teaser', assetId: asset.id, atFrame: at, spliceEndFrame: at + splice, fromNative: startNative,
      toNative: startNative, beats: action.beats, quantize: 'bar', gridSource: map.grid.source, exitFrame: exitAt, exitNative: shadow,
      capBeats: action.beats, released: false, periodFrames: length, teaser: {assetId: warm.assetId, incomingNative: incomingStart, gain}};
    this.perfLoops.set(side, move);
    this.cancelPairSearch('the playhead moved');
    return {status: 'prepared', reason: `Teaser of ${action.beats} beats from the next song prepared on the next bar (${(20 * Math.log10(gain)).toFixed(1)} dB); `
      + `the song resumes at ${(shadow / rate).toFixed(2)} s, where it would have been.`,
      teaser: {side, atFrame: at, exitFrame: exitAt, endFrame: exitAt + splice, startNative, shadowNative: shadow}};
  }

  /** EMF-S24: withdraw a prepared teaser before it engages (at least one render quantum ahead). Nothing audible changes. */
  cancelEngineTeaser(side: DeckId): IntentExecution {
    const move = this.perfLoops.get(side);
    if (!move || move.kind !== 'teaser') return {status: 'refused', reason: 'rack: no prepared teaser on this deck.'};
    if (this.clock.currentFrame + 128 >= move.atFrame) return {status: 'refused', reason: 'too-late: the teaser is about to play or playing.'};
    const voice = this.deckVoice(side);
    if (!voice || voice.set.asset.id !== move.assetId || !voice.source.cancelLoop()) return {status: 'refused', reason: 'too-late: the teaser could not be withdrawn.'};
    this.perfLoops.delete(side);
    return {status: 'cancelled', reason: 'The teaser was withdrawn before it was heard; the song keeps playing from where it was.'};
  }

  private retireFx(frame = this.clock.currentFrame): void {
    for (let i = this.fxMoves.length - 1; i >= 0; i--) if (this.fxMoves[i]!.endFrame <= frame) this.fxMoves.splice(i, 1);
  }

  private performRack(action: RackPerformAction, owner: RackOwner, dryRun: boolean,
    result: (status: PerformResult['status'], reason: string, fx?: FxMove) => PerformResult): PerformResult {
    const master = this.master;
    if (!this.routeFree || !master) return result('refused', 'rack-disabled: effects need a set.');
    const rack = master.rack;
    if (!rack) {
      const state = master.state();
      return result('refused', state.status === 'loading' ? 'rack-disabled: the effect rack is still loading.' : `rack-disabled: ${state.disabledReason}`);
    }
    this.retireFx();
    if (action.kind === 'fx-off' || action.kind === 'fx-on') {
      if (dryRun) return rack.enabled ? result('applied', `${action.kind === 'fx-off' ? 'FX off' : 'FX on'} allowed.`) : result('refused', `rack-disabled: ${rack.disabledReason}`);
      if (action.kind === 'fx-off') {
        const off = rack.fxOff();
        if (off.status !== 'off') return result('refused', `${off.reason}: ${off.detail}`);
        this.fxMoves.length = 0;
        return result('applied', `FX off: every send is closed and every effect silent within 50 ms (by frame ${off.silentByFrame}). New effects are refused until FX on.`);
      }
      const on = rack.fxOn();
      if (on.status !== 'on') return result('refused', `${on.reason}: ${on.detail}`);
      return result('applied', 'FX on: effects can be thrown again. Nothing that FX off stopped resumes.');
    }
    const side = action.side, voice = this.deckVoice(side), name = `Deck ${side.toUpperCase()}`;
    if (!voice) return result('refused', `invalid: ${name} has no song.`);
    if (!this.wantsRunning || this.state === 'loading' || this.context.state !== 'running') return result('refused', 'invalid: playback is not running.');
    if (!rack.enabled) return result('refused', `rack-disabled: ${rack.disabledReason}`);
    if (rack.fxOffActive) return result('refused', 'fx-off: FX are off; press FX on first.');
    const now = this.clock.currentFrame, rate = this.clock.sampleRate;
    const sync = voice.source.effectSyncProblem(now);
    if (sync) return result('refused', `invalid: ${sync}`);
    const map = this.transport(side);
    if (!map) return result('refused', `invalid: ${name} has no beat grid to sync the effect to.`);
    // Beat sync: tempo from the deck's own grid at the fire frame (the local beat length, nudge included).
    const bpmAt = (frame: number): number => {
      const beat = Math.floor(map.beatIndexAt(map.sourceAt(frame)));
      return 60 * rate / (map.nativeAtBeat(beat + 1) - map.nativeAtBeat(beat));
    };
    const quantize: 'beat' | 'bar' = action.kind === 'riser' ? 'bar' : action.quantize;
    let at: number, bpm: number, endFrame = 0;
    if (action.kind === 'riser') {
      bpm = bpmAt(now);
      if (!Number.isFinite(bpm) || bpm <= 0) return result('refused', `invalid: ${name} has no usable tempo.`);
      endFrame = gridLineAtOrAfter(map, now + map.leadFrames + rackBarFrames(bpm, rate, action.bars), BEATS_PER_BAR);
      at = endFrame - rackBarFrames(bpm, rate, action.bars);
    } else {
      at = map.nextQuantum(now, quantize);
      bpm = bpmAt(at);
    }
    if (!Number.isFinite(bpm) || bpm <= 0) return result('refused', `invalid: ${name} has no usable tempo.`);
    if ((action.kind === 'riser' ? endFrame : at) >= voice.source.endFrame) return result('refused', `invalid: the song on ${name} ends before the effect would start.`);
    const seed = at % 0x7fffffff, base = {side, owner, bpm, gridSource: map.grid.source, quantize} as const;
    if (dryRun) return result('prepared', 'The effect can be requested; the rack decides at scheduling time.');
    const source = RACK_SOURCE_IDS[side];
    let answer: RackResult, extra: Partial<FxMove>, text: string;
    const unit = quantize === 'bar' ? 'next bar' : 'next beat', tempo = `${bpm.toFixed(1)} BPM, ${GRID_SOURCE_LABELS[map.grid.source]}`;
    switch (action.kind) {
      case 'echo-throw':
        answer = rack.echoThrow({source, owner, atFrame: at, beats: action.beats, bpm, delayBeats: action.delay});
        extra = {beats: action.beats, delayBeats: action.delay};
        text = `Echo throw on ${name}: ${action.delay} beat delay (${(beatDelayFrames(bpm, action.delay, rate) / rate * 1000).toFixed(0)} ms), send open ${action.beats} beat${action.beats === 1 ? '' : 's'} from the ${unit} (${tempo}); the tail fades within 8 s.`;
        break;
      case 'reverb-throw':
        answer = rack.reverbThrow({source, owner, atFrame: at, beats: action.beats, bpm});
        extra = {beats: action.beats};
        text = `Reverb throw on ${name}: send open ${action.beats} beat${action.beats === 1 ? '' : 's'} from the ${unit} (${tempo}).`;
        break;
      case 'riser':
        answer = rack.riser({owner, bpm, bars: action.bars, endFrame, seed});
        extra = {bars: action.bars, seed};
        text = `Noise riser of ${action.bars} bars ending on a downbeat of ${name} (${tempo}).`;
        break;
      default:
        answer = rack.impact({owner, atFrame: at, seed});
        extra = {seed};
        text = `Impact on the ${unit} of ${name} (${tempo}).`;
    }
    if (answer.status === 'refused') return result('refused', `${answer.reason}: ${answer.detail}`);
    const fx: FxMove = {kind: action.kind, slot: answer.slot, atFrame: answer.atFrame, closeFrame: answer.closeFrame, endFrame: answer.endFrame, ...base, ...extra};
    this.fxMoves.push(fx);
    return result('prepared', `${text} Starts in ${((answer.atFrame - now) / rate).toFixed(2)} s; the master stays at or below -1 dBTP.`, fx);
  }

  private performDeck(action: DeckPerformAction, options: {readonly dryRun?: boolean; readonly ignorePending?: boolean},
    result: (status: PerformResult['status'], reason: string, move?: PreparedMove) => PerformResult): PerformResult {
    const side = action.side, dryRun = options.dryRun === true;
    if (!this.routeFree || !this.deckMixer) return result('refused', 'Performance actions need a set.');
    const voice = this.deckVoice(side);
    if (!voice) return result('refused', `Deck ${side.toUpperCase()} has no song.`);
    const asset = voice.set.asset, sha = asset.file.sha256, rate = this.clock.sampleRate, fileRate = asset.file.sample_rate;
    if (action.kind === 'nudge') {
      const limit = gridOffsetLimitFrames(fileRate);
      const next = this.gridOffsetOf(sha) + action.steps * nudgeStepFrames(fileRate);
      if (Math.abs(next) > limit) return result('refused', `The grid nudge is already at its ${Math.round(1000 * limit / fileRate)} ms limit.`);
      if (dryRun) return result('applied', 'Grid nudge allowed.');
      this.setGridOffset(sha, next);
      return result('applied', `Grid nudged ${action.steps > 0 ? 'later' : 'earlier'}; now ${(1000 * next / fileRate).toFixed(1)} ms. Only later quantized actions use it; the music is unchanged.`);
    }
    if (action.kind === 'cue-set' || action.kind === 'cue-clear') {
      // Editing a cue never moves audio, so it needs no arbitration.
      const store = this.cueStore, label = `Cue ${action.slot + 1}`;
      if (!store) return result('refused', 'Hot cues need the cue store; none is connected to this player.');
      const stored = (): {readonly slot: number; readonly frame: number} | undefined => store.get(sha)?.slots.find(s => s.slot === action.slot);
      if (action.kind === 'cue-clear') {
        if (!stored()) return result('refused', `${label} is empty on this song.`);
        if (dryRun) return result('applied', `${label} can be cleared.`);
        void store.clearCue(sha, action.slot).catch(() => undefined);
        if (stored()) return result('refused', `${label} could not be cleared.`);
        return result('applied', `${label} cleared on this song.`);
      }
      const map = this.transport(side);
      if (!map) return result('refused', 'The deck has no playhead to mark.');
      const native = snapNative(map, map.sourceAt(this.clock.currentFrame), action.snap);
      const frame = Math.round(native * fileRate / rate);
      if (native < 0 || native >= map.nativeFrames) return result('refused', `${label} would fall outside the song.`);
      const edit = {frame, snap: action.snap, gridSource: map.grid.measured ? 'measured' as const : 'requested' as const};
      if (dryRun) return result('applied', `${label} can be set.`);
      void store.setCue(sha, action.slot, edit).catch(() => undefined);
      if (stored()?.frame !== frame) return result('refused', `${label} could not be stored.`);
      return result('applied', `${label} set at ${(native / rate).toFixed(3)} s of the song (${action.snap === 'none' ? 'not snapped' : `snapped to the nearest ${action.snap}`}, ${GRID_SOURCE_LABELS[map.grid.source]}).`);
    }
    const pendingHandover = this.plan !== null || this.mixAbort !== null;
    if (pendingHandover && !options.ignorePending) {
      return result('refused', 'A handover is being prepared or is scheduled; the DJ must re-plan it around a playhead move.');
    }
    const now = this.clock.currentFrame;
    const loopMove = this.perfLoops.get(side);
    if (action.kind === 'release' || (action.kind === 'cancel' && loopMove)) {
      if (!loopMove) return result('refused', `No loop or roll on deck ${side.toUpperCase()}.`);
      const what = loopMove.kind === 'roll' ? 'roll' : 'loop';
      if (now < loopMove.atFrame) {
        // Not engaged yet: releasing or cancelling withdraws it.
        if (now + 128 >= loopMove.atFrame) return result('refused', `Too late: the ${what} is about to engage.`);
        if (dryRun) return result('cancelled', `The prepared ${what} can be cancelled.`, loopMove);
        if (!voice.source.cancelLoop()) return result('refused', `Too late: the ${what} could not be withdrawn.`);
        this.perfLoops.delete(side);
        return result('cancelled', `Prepared ${what} cancelled; the song keeps playing from where it was.`, loopMove);
      }
      return this.releaseLoop(side, voice, loopMove, dryRun, result);
    }
    if (action.kind === 'cancel') {
      const move = this.perfMoves.get(side);
      if (!move) return result('refused', `No prepared jump, cue or loop on deck ${side.toUpperCase()}.`);
      if (move.kind === 'live-nudge') return result('refused', 'A live nudge cannot be withdrawn; nudge the other way instead.');
      if (now + 128 >= move.atFrame) return result('refused', 'Too late: the move is about to fire or has fired.');
      if (dryRun) return result('cancelled', 'The prepared move can be cancelled.', move);
      if (!voice.source.cancelSegment()) return result('refused', 'Too late: the move could not be withdrawn.');
      this.perfMoves.delete(side);
      return result('cancelled', `Prepared ${move.kind === 'cue' ? 'cue' : 'jump'} cancelled; the song keeps playing from where it was.`, move);
    }
    // Playhead moves: jump, cue trigger, loop, roll, live nudge.
    if (this.perfMoves.has(side)) return result('refused', 'A jump is already prepared on this deck; cancel it or let it fire first.');
    const why = this.performanceReady(side, !!options.ignorePending);
    if (why) return result('refused', why);
    const map = this.transport(side);
    if (!map) return result('refused', 'The deck has no playhead to move.');
    const gridSource = map.grid.source, gridLabel = GRID_SOURCE_LABELS[gridSource];
    // On the DJ's re-plan path a not-yet-audible handover exit (which shortens the voice) is cancelled first.
    const songEnd = options.ignorePending ? Math.max(voice.source.endFrame, map.clockAt(map.nativeFrames)) : voice.source.endFrame;
    const commitMove = (move: PreparedMove, schedule: () => void, reason: string, loop = false): PerformResult => {
      if (dryRun) return result('prepared', 'The move can be scheduled.', move);
      try { schedule(); }
      catch (error) { return result('refused', `${error instanceof Error ? error.message : String(error)} The song keeps playing unchanged.`); }
      (loop ? this.perfLoops : this.perfMoves).set(side, move);
      // A background pair-search table planned from the old playhead is stale now.
      this.cancelPairSearch('the playhead moved');
      return result('prepared', reason, move);
    };
    if (action.kind === 'jump' || action.kind === 'cue-trigger') {
      let toNative: number, label: string;
      const at = map.nextQuantum(now, action.quantize), fromNative = map.sourceAt(at);
      if (action.kind === 'jump') {
        toNative = map.jumpTarget(fromNative, action.beats);
        if (!map.targetInRange(toNative)) {
          return result('refused', `A ${action.beats > 0 ? '+' : ''}${action.beats} beat jump would leave the song (the target must be at least one bar before the end).`);
        }
        label = `Jump ${action.beats > 0 ? '+' : ''}${action.beats} beat${Math.abs(action.beats) === 1 ? '' : 's'}`;
      } else {
        if (!this.cueStore) return result('refused', 'Hot cues need the cue store; none is connected to this player.');
        const cue = this.cueStore.get(sha)?.slots.find(s => s.slot === action.slot);
        if (!cue) return result('refused', `Cue ${action.slot + 1} is empty on this song.`);
        toNative = Math.round(cue.frame * rate / fileRate);
        if (!map.targetInRange(toNative)) return result('refused', `Cue ${action.slot + 1} is too close to the end of the song (at least one bar must follow it).`);
        label = `Cue ${action.slot + 1} (${(toNative / rate).toFixed(2)} s)`;
      }
      if (at + map.spliceFrames >= songEnd) return result('refused', 'The song ends before the move could finish.');
      const move: PreparedMove = {side, kind: action.kind === 'jump' ? 'jump' : 'cue', assetId: asset.id, atFrame: at,
        spliceEndFrame: at + map.spliceFrames, fromNative, toNative, beats: action.kind === 'jump' ? action.beats : 0,
        quantize: action.quantize, gridSource, ...(action.kind === 'cue-trigger' ? {slot: action.slot} : {})};
      const unit = action.quantize === 'off' ? 'unquantized, 100 ms ahead' : `on the next ${action.quantize}`;
      return commitMove(move, () => voice.source.scheduleSegment(this.clock.stamp(at), toNative, map.spliceFrames),
        `${label} prepared ${unit} (${gridLabel}). Cancellable until it fires.`);
    }
    if (action.kind === 'loop' || action.kind === 'roll') {
      const roll = action.kind === 'roll', what = roll ? 'roll' : 'loop';
      const beats = roll ? 1 / action.division : action.beats, quantize: QuantizeUnit = roll ? 'beat' : action.quantize;
      const earliest = now + map.leadFrames;
      const at = roll ? gridLineAtOrAfter(map, earliest, beats) : quantize === 'off' ? earliest : map.nextQuantum(now, quantize);
      const startNative = map.sourceAt(at), startBeat = map.beatIndexAt(startNative);
      const periodFrames = map.nativeAtBeat(startBeat + beats) - map.nativeAtBeat(startBeat);
      const splice = map.spliceFrames, endLimit = map.nativeFrames - Math.ceil(map.barFrames);
      const exitNativeFor = (b: number): number => Math.round(map.nativeAtBeat(startBeat + b));
      let capBeats = roll ? ROLL_CAP_BEATS : LOOP_CAP_BEATS;
      while (capBeats > beats && (exitNativeFor(capBeats) > endLimit || exitNativeFor(capBeats) - startNative > LOOP_CAP_SECONDS * rate)) capBeats -= beats;
      const exitNative = exitNativeFor(capBeats), exitAt = at + exitNative - startNative;
      if (exitNative > endLimit) return result('refused', `Not enough song left for this ${what} (at least one bar must follow its exit).`);
      if (exitAt + splice >= songEnd) return result('refused', `The song ends before the ${what} could finish.`);
      const spec: LoopPassageSpec = {startNative, periodFrames, frames: exitAt + splice - at + 1, seamFrames: Math.round(LOOP_SEAM_SECONDS * rate)};
      const problem = loopPassageProblem(spec, map.nativeFrames);
      if (problem) return result('refused', problem);
      const move: PreparedMove = {side, kind: roll ? 'roll' : 'loop', assetId: asset.id, atFrame: at, spliceEndFrame: at + splice,
        fromNative: startNative, toNative: startNative, beats, quantize, gridSource, exitFrame: exitAt, exitNative, capBeats,
        released: false, periodFrames};
      const size = roll ? `1/${action.division} beat` : `${beats === 0.5 ? '1/2' : beats} beat${beats === 1 ? '' : 's'}`;
      const where = roll ? `on the next 1/${action.division}-beat line` : quantize === 'off' ? 'unquantized, 100 ms ahead' : `on the next ${quantize}`;
      const capText = capBeats % 4 === 0 ? `${capBeats / 4} bar${capBeats === 4 ? '' : 's'}` : `${capBeats} beats`;
      return commitMove(move, () => {
        const native = voice.source.nativeRecording.buffer;
        const channels = Array.from({length: native.numberOfChannels}, (_, i) => native.getChannelData(i));
        const rendered = renderLoopPassage(channels, spec);
        const passage = this.context.createBuffer(native.numberOfChannels, spec.frames, rate);
        rendered.forEach((data, i) => passage.copyToChannel(data as Float32Array<ArrayBuffer>, i));
        voice.source.scheduleLoop(this.clock.stamp(at), {passage, startNative, exitAt, spliceFrames: splice});
      }, `Slip ${what} of ${size} prepared ${where} (${gridLabel}). The song keeps running underneath; it exits where the song would have been, automatically after ${capText} unless released first.`, true);
    }
    // Live nudge: a brief speed bend (at most 2%) that moves this deck 5 ms; memory only.
    const step = Math.round(LIVE_NUDGE_STEP_SECONDS * rate), limit = Math.round(LIVE_NUDGE_LIMIT_SECONDS * rate);
    const current = this.liveNudgeFrames(side);
    const offset = action.kind === 'live-nudge-reset' ? -current : action.steps * step;
    if (offset === 0) return result('refused', 'There is no live nudge to undo on this deck.');
    if (Math.abs(current + offset) > limit) return result('refused', `The live nudge is already at its ${Math.round(LIVE_NUDGE_LIMIT_SECONDS * 1000)} ms limit.`);
    const bendFrames = liveBendFrames(offset), at = Math.ceil((now + map.leadFrames) / 128) * 128;
    const fromNative = map.sourceAt(at + bendFrames), toNative = fromNative + offset;
    if (toNative < 0 || toNative >= map.nativeFrames - Math.ceil(map.barFrames) || at + bendFrames >= songEnd - offset) {
      return result('refused', 'The song ends too soon for a live nudge.');
    }
    const move: PreparedMove = {side, kind: 'live-nudge', assetId: asset.id, atFrame: at, spliceEndFrame: at + bendFrames,
      fromNative, toNative, beats: 0, quantize: 'off', gridSource, offsetFrames: offset};
    const total = current + offset, ms = (frames: number): string => `${frames > 0 ? '+' : ''}${(1000 * frames / rate).toFixed(1)} ms`;
    const committed = commitMove(move, () => voice.source.scheduleBend(this.clock.stamp(at), offset, bendFrames),
      `${action.kind === 'live-nudge-reset' ? 'Live nudge reset' : `Live nudge ${offset > 0 ? 'ahead' : 'back'}`}: the speed bends by ` +
      `${(100 * offset / bendFrames).toFixed(2)}% for ${(bendFrames / rate).toFixed(2)} s; deck offset now ${ms(total)} (memory only, never saved).`);
    if (!dryRun && committed.status === 'prepared') {
      if (total === 0) this.liveOffsets.delete(side); else this.liveOffsets.set(side, {assetId: asset.id, frames: total});
    }
    return committed;
  }

  /** Brings an engaged loop's exit forward to its next quantized line (a roll: its next subdivision line). */
  private releaseLoop(side: DeckId, voice: Voice & {source: RecordedSource}, move: PreparedMove, dryRun: boolean,
    result: (status: PerformResult['status'], reason: string, move?: PreparedMove) => PerformResult): PerformResult {
    const now = this.clock.currentFrame, what = move.kind === 'roll' ? 'roll' : 'loop', exitFrame = move.exitFrame!;
    if (move.released) return result('refused', `The ${what} is already released; it exits on its line.`);
    if (now + 128 >= exitFrame) return result('refused', `Too late: the ${what} is already exiting.`);
    const map = this.transport(side);
    if (!map) return result('refused', 'The deck has no playhead to move.');
    // The transport follows the shadow (where the song would be), so grid lines are the song's own lines.
    const earliest = Math.max(now + map.leadFrames, move.spliceEndFrame + 1);
    const at = move.kind === 'roll' ? gridLineAtOrAfter(map, earliest, move.beats)
      : move.quantize === 'off' ? earliest : gridLineAtOrAfter(map, earliest, move.quantize === 'bar' ? 4 : 1);
    if (at >= exitFrame) return result('refused', `The ${what} already exits at or before its next ${move.kind === 'roll' ? 'line' : move.quantize}; nothing to release.`);
    const exitNative = move.fromNative + at - move.atFrame;
    const released: PreparedMove = {...move, exitFrame: at, exitNative, released: true};
    if (dryRun) return result('prepared', `The ${what} can be released.`, released);
    try { voice.source.retimeLoopExit(this.clock.stamp(at)); }
    catch (error) { return result('refused', `${error instanceof Error ? error.message : String(error)} The ${what} keeps its scheduled exit.`); }
    this.perfLoops.set(side, released);
    this.cancelPairSearch('the playhead moved');
    const unit = move.kind === 'roll' ? 'subdivision line' : move.quantize === 'off' ? 'moment (100 ms ahead)' : move.quantize;
    return result('prepared', `${what === 'roll' ? 'Roll' : 'Loop'} release prepared on the next ${unit}: the song resumes at ${(exitNative / this.clock.sampleRate).toFixed(2)} s, where it would have been.`, released);
  }

  private rackSnapshot(frame: number): RackSnapshot | null {
    if (!this.master) return null;
    this.retireFx(frame);
    const state = this.master.state();
    // Effects become audible to the listener one limiter delay after their graph-clock start.
    const heard = frame - state.latencyFrames;
    return {status: state.status, limiter: state.status, disabledReason: state.disabledReason, fxOff: state.fxOff, ceilingDbtp: -1,
      latencyFrames: state.latencyFrames, owners: {...state.owners}, busyUntil: {...state.busyUntil},
      prepared: this.fxMoves.filter(m => heard < m.atFrame).map(m => ({...m})),
      audible: this.fxMoves.filter(m => heard >= m.atFrame && heard < m.endFrame).map(m => ({...m}))};
  }

  /** Records a refusal decided by the DJ (for example an audible handover) as the latest requested action. */
  notePerformRefusal(action: PerformAction, reason: string): void { this.perfRequested = {action: structuredClone(action), status: 'refused', reason}; }

  /** Moves whose fire frame has passed become the deck's last audible move; loops retire once their exit has spliced. */
  private retirePerformedMoves(): void {
    const now = this.clock.currentFrame;
    for (const [side, move] of [...this.perfMoves]) {
      const voice = this.deckVoice(side);
      if (!voice || voice.set.asset.id !== move.assetId) { this.perfMoves.delete(side); continue; }
      if (now >= move.atFrame) { this.perfMoves.delete(side); this.perfLast.set(side, move); }
    }
    for (const [side, move] of [...this.perfLoops]) {
      const voice = this.deckVoice(side);
      if (!voice || voice.set.asset.id !== move.assetId) { this.perfLoops.delete(side); continue; }
      if (now >= move.exitFrame! + move.spliceEndFrame - move.atFrame) { this.perfLoops.delete(side); this.perfLast.set(side, move); continue; }
      if (voice.source.loopState?.at !== move.atFrame) this.perfLoops.delete(side);
    }
  }

  private performanceSnapshot(frame: number): PerformanceSnapshot {
    if (!this.routeFree) return {requested: this.perfRequested, prepared: [], audible: [], rack: null};
    this.retirePerformedMoves();
    const audible: AudibleDeckTransport[] = [];
    // S22 increment 3b: what reaches the output now left the decks one limiter delay ago (0 without the limiter).
    const heard = frame - this.outputLatencyFrames;
    for (const side of ['a', 'b'] as const) {
      const voice = this.deckVoice(side), map = voice ? this.transport(side) : null;
      if (!voice || !map) continue;
      const at = Math.max(heard, voice.start.at.frame);
      const nativeFrame = map.sourceAt(at), sha = voice.set.asset.file.sha256, offset = this.gridOffsetOf(sha);
      const last = this.perfLast.get(side), lm = this.perfLoops.get(side);
      const loop: ActiveLoop | null = lm && lm.kind !== 'teaser' && frame >= lm.atFrame ? {kind: lm.kind === 'roll' ? 'roll' : 'loop', beats: lm.beats,
        startNative: lm.fromNative, shadowNative: nativeFrame, exitFrame: lm.exitFrame!, exitNative: lm.exitNative!, released: lm.released === true,
        audibleNative: at < lm.exitFrame! ? loopAudibleNative(Math.max(0, at - lm.atFrame), {startNative: lm.fromNative, periodFrames: lm.periodFrames!}) : nativeFrame} : null;
      audible.push({side, assetId: voice.set.asset.id, nativeFrame, beat: map.beatAt(at), gridSource: map.grid.source,
        gridLabel: GRID_SOURCE_LABELS[map.grid.source], gridOffsetFileFrames: offset,
        gridOffsetMs: Math.round(10000 * offset / voice.set.asset.file.sample_rate) / 10,
        notReady: this.performanceReady(side), lastMove: last && last.assetId === voice.set.asset.id ? {...last} : null,
        loop, liveNudgeMs: Math.round(10000 * this.liveNudgeFrames(side) / this.clock.sampleRate) / 10});
    }
    return {requested: this.perfRequested ? structuredClone(this.perfRequested) : null,
      prepared: [...this.perfMoves.values(), ...[...this.perfLoops.values()].filter(m => frame < m.atFrame)].map(m => ({...m})), audible,
      rack: this.rackSnapshot(frame)};
  }


  /** Asset IDs of every set recording in pack (catalogue) order. */
  setSongs(): readonly AudioAsset[] {
    return this.loaded.pack.assets.filter(a => a.source_kind === 'recording');
  }

  /** Live UI supplies the worker dependency; test/offline consumers can supply their own gate. */
  private async checkSelectedMix(request: PrecheckRequest, signal: AbortSignal,
    current: () => boolean, retry = false, retryUnavailable = false): Promise<PrecheckReport | null | false> {
    if (!this.mixPrecheck) return null;
    this.mix = {phase: 'preparing', summary: null, reason: 'Checking the selected DJ plan before scheduling audio…'};
    let report: PrecheckReport, threw = false;
    try { report = await this.mixPrecheck(request, signal); }
    catch (error) {
      if (!current()) return null;
      threw = true;
      report = {version: PRECHECK_PROTOCOL, status: 'unavailable', evaluation: null, coverage: null,
        reason: error instanceof Error ? error.message : String(error)};
    }
    if (!current()) return null;
    const allowed = report.status === 'pass' || report.status === 'warn';
    // Part B (design review G11): an 'unavailable' report (worker timeout, window too large) tries the next
    // candidate once per request, since it may be shorter. A thrown gate error is not a candidate defect and
    // still stops at once. Nothing unchecked is ever scheduled.
    if (!allowed && retry && (report.status === 'fail' || report.status === 'unavailable' && retryUnavailable && !threw)) {
      // S21: a rejected candidate is excluded and the next one is tried; nothing was scheduled.
      this.mix = {phase: 'preparing', summary: null, precheck: report, reason: precheckLabel(report) + '. Trying the next handover candidate…'};
      return false;
    }
    const reason = precheckLabel(report) + (allowed ? '. Your manual controls still apply.' : '. The playing song is unchanged.');
    this.mix = {phase: allowed ? 'preparing' : 'unavailable', summary: null, reason, precheck: report};
    requireAudio(allowed, reason);
    return report;
  }

  /**
   * Optional warm-up for the likely next song: decode and analyze it now so Next is quick.
   * Only this one song is retained beyond the playing voices.
   */
  async warmSetSong(assetId: string): Promise<SongAnalysisResult> {
    requireAudio(this.routeFree, 'Warm-up needs a set pack.');
    this.retainSetSongs([assetId]);
    const recording = await this.decodeSetSong(assetId);
    return this.analyses.analyzeSong(recording, this.mixRuntime);
  }

  /** S21 seeded explore mode for set handovers (null = deterministic Auto). Seeds advance per handover. */
  setTransitionExplore(seed: number | null): void {
    requireAudio(seed === null || Number.isSafeInteger(seed) && seed >= 0 && seed < 2 ** 31, 'Explore seed must be an integer from 0.');
    this.explore = seed === null ? null : {seed, next: seed};
  }
  get transitionExplore(): number | null { return this.explore?.seed ?? null; }

  // ---------------------------------------------------------------------------------------
  // DJ booth settings (dj-settings@1): allowed styles, max stretch, wait bars, explore level, pair search mode
  // ---------------------------------------------------------------------------------------
  private djSettings: {readonly effective: EffectiveDjSettings; readonly stamp: SettingsStamp; readonly planner: TransitionSettings} | null = null;
  /**
   * Applies the owner's booth settings. Until this is called the player behaves exactly as before and records no
   * settings stamp. `urlPairSearch` is the `?pairsearch=` override. A change that affects planning cancels and restarts
   * the pair search so no stale plan table is used.
   */
  setDjSettings(settings: DjSettings, urlPairSearch: PairSearchMode | null = null): SettingsStamp {
    const effective = resolveDjSettings(settings, urlPairSearch);
    const before = this.djSettings?.stamp.id ?? null;
    const stamp = settingsStamp(settings, urlPairSearch);
    this.djSettings = {effective, stamp, planner: transitionSettingsOf(effective)};
    this.setPairSearch(effective.pairSearch);
    if (before !== stamp.id && this.pairJob) {
      const target = this.pairJob.targetId;
      this.cancelPairSearch('DJ settings changed');
      this.preparePair(target);
    }
    return stamp;
  }
  get djSettingsStamp(): SettingsStamp | null { return this.djSettings?.stamp ?? null; }
  get effectiveDjSettings(): EffectiveDjSettings | null { return this.djSettings?.effective ?? null; }
  private plannerSettings(): {settings?: TransitionSettings} { return this.djSettings ? {settings: this.djSettings.planner} : {}; }
  private explore: {seed: number; next: number} | null = null;

  // ---------------------------------------------------------------------------------------
  // Transition engine increment 6: learning (engine-learning@1). Active only once booth settings are applied.
  // ---------------------------------------------------------------------------------------
  private learning: {snapshot: PriorSnapshot; history: SelectionKind[]} = {snapshot: defaultPriorSnapshot(), history: []};
  /** Applies a prior snapshot (em.transition-prior.v1); null returns the defaults. Used from the next handover on. */
  setTransitionPriors(snapshot: PriorSnapshot | null): void { this.learning = {...this.learning, snapshot: snapshot ?? defaultPriorSnapshot()}; }
  /**
   * EMF-S23: pinned handovers (`transition-pins@1`). With a lookup, Next tries the pinned engine candidate for the exact
   * (playing song -> next song) audio pair through the exact-candidate planner call, pre-checks it like any other plan and
   * falls back to the normal ladder with a visible note when it cannot be used. null (the default) changes nothing.
   */
  setTransitionPins(lookup: PinLookup | null): void { this.pinLookup = lookup; }
  private pinLookup: PinLookup | null = null;
  get transitionPriors(): PriorSnapshot { return this.learning.snapshot; }
  /** Selection kinds of the handovers recorded this session, newest last (the explore cap's window). */
  get learningHistory(): readonly SelectionKind[] { return [...this.learning.history]; }

  // ---------------------------------------------------------------------------------------
  // Transition engine increment 3: pair search (pair-search@1)
  // ---------------------------------------------------------------------------------------
  private pairSearchMode: PairSearchMode = 'off';
  private pairJob: PairJob | null = null;
  private readonly decisions = new DecisionJournal();
  private lastFamily: string | null = null;

  /**
   * 'off' (default): no background search. 'shadow': the search runs and its would-be choice is logged while the
   * existing path schedules. 'live': Next schedules from the pair plan table (L0, then L1), then the existing ladder.
   */
  setPairSearch(mode: PairSearchMode): void {
    requireAudio(PAIR_SEARCH_MODES.includes(mode), 'Unknown pair search mode.');
    this.pairSearchMode = mode;
    if (mode === 'off') this.cancelPairSearch('pair search switched off');
  }
  get pairSearch(): PairSearchMode { return this.pairSearchMode; }
  /** In-memory decision journal (newest last; bounded). */
  decisionJournal(): readonly JournalEntry[] { return this.decisions.entries(); }
  /** Kept-audio lookup for tests and diagnostics: true when Next can schedule this candidate without rendering. */
  pairSearchKeeps(candidateId: string): boolean { return !!this.pairJob?.search?.preparedFor(candidateId); }
  /** The current pair plan table (read-only use), or null. */
  pairPlanTable(): PairSearch<KeptPlan>['table'] | null { return this.pairJob?.search?.table ?? null; }

  pairSearchReadiness(): PairSearchReadiness {
    const job = this.pairJob, progress = job?.search?.progress() ?? null;
    if (this.pairSearchMode === 'off') return {mode: 'off', targetId: null, phase: 'idle', progress: null, text: 'Pair search off.'};
    if (!job) return {mode: this.pairSearchMode, targetId: null, phase: 'idle', progress: null, text: `Pair search (${this.pairSearchMode}): waiting for a next song.`};
    const median = progress?.medianCheckMs ?? null;
    const text = job.phase === 'analysing' ? `Pair search (${this.pairSearchMode}): analysing the pair…`
      : job.phase === 'failed' ? `Pair search (${this.pairSearchMode}) unavailable: ${job.reason}`
      : `Pair search (${this.pairSearchMode}): ${progress?.checkedPlans ?? 0} checked plan${progress?.checkedPlans === 1 ? '' : 's'} in ${progress?.slots ?? 0} exit slots` +
        `${median !== null ? ` · median ${median} ms per render+check` : ''}${job.phase === 'done' ? ' · search finished' : job.phase === 'halted' ? ' · stopped' : ''}.`;
    return {mode: this.pairSearchMode, targetId: job.targetId, phase: job.phase, progress, text};
  }

  /**
   * Starts (or keeps) the background pair search for (playing song -> `targetId`). Idempotent; a different next
   * song or a new playing voice cancels the old search and starts again. Call it whenever the queue head may have
   * changed. It never schedules audio and never touches the visible mix state.
   */
  preparePair(targetId: string | null): void {
    if (this.pairSearchMode === 'off' || !this.routeFree || !this.mixPrecheck || this.state === 'closed') { this.cancelPairSearch('pair search off'); return; }
    if (this.mixAbort) return; // A handover is being prepared; it owns the CPU and this job's table.
    this.settleCompletedTransition();
    const from = this.voices.length === 1 && !this.plan ? this.voices[0]! : null;
    const valid = !!from && !!targetId && from.source instanceof RecordedSource && !!from.set && targetId !== from.set.asset.id &&
      this.setSongs().some(a => a.id === targetId);
    if (!valid) {
      if (this.pairJob && (this.plan === null || this.pairJob.voice !== this.voices[0])) this.cancelPairSearch('no pair to search');
      return;
    }
    const job = this.pairJob;
    if (job && job.targetId === targetId && job.voice === from && job.phase !== 'halted') return;
    this.cancelPairSearch(job ? 'the next song or playing song changed' : 'new pair');
    const next: PairJob = {targetId: targetId!, voice: from!, fromId: from!.set!.asset.id, abort: new AbortController(),
      phase: 'analysing', reason: '', search: null, ctx: null};
    this.pairJob = next;
    this.journal(next, 'search-started', `Pair search started (${this.pairSearchMode}).`);
    void this.runPairSearch(next);
  }

  private journal(job: PairJob, kind: JournalEntry['kind'], text: string, engine?: EngineRecord): void {
    this.decisions.add({at: new Date().toISOString(), fromId: job.fromId, toId: job.targetId, kind, text, ...(engine ? {engine} : {})});
  }

  private cancelPairSearch(reason: string): void {
    const job = this.pairJob;
    if (!job) return;
    this.pairJob = null;
    job.abort.abort();
    job.search?.cancel();
    if (job.phase === 'analysing' || job.phase === 'searching') this.journal(job, 'search-cancelled', `Pair search cancelled: ${reason}.`);
  }

  private async runPairSearch(job: PairJob): Promise<void> {
    const live = (): boolean => this.pairJob === job && !job.abort.signal.aborted;
    try {
      const from = job.voice, outgoing = from.source as RecordedSource, fromSet = from.set!;
      const toAsset = this.setSongs().find(a => a.id === job.targetId)!;
      const rate = this.clock.sampleRate;
      this.retainSetSongs([job.targetId]);
      const toRecording = await this.decodeSetSong(job.targetId);
      if (!live()) return;
      const [a, b] = await Promise.all([this.analyses.analyzeSong(outgoing.nativeRecording, this.mixRuntime),
        this.analyses.analyzeSong(toRecording, this.mixRuntime)]);
      if (!live()) return;
      if (!a.ok || !b.ok) throw new Error(!a.ok ? `song A analysis: ${a.reason}` : `song B analysis: ${(b as {reason: string}).reason}`);
      const analysisA = a.analysis, analysisB = b.analysis;
      const gridA = setBarGrid(fromSet.asset, analysisA, rate), gridB = setBarGrid(toAsset, analysisB, rate);
      const at = new Date().toISOString();
      // Stage 1 reads the dossiers only. They are built from the same cached whole-song analyses the store uses.
      const dossierA = buildSongDossier(analysisA, {identity: identityOfAsset(fromSet.asset), channels: fromSet.asset.file.channels === 1 ? 1 : 2, analysisMs: 0, at});
      const dossierB = buildSongDossier(analysisB, {identity: identityOfAsset(toAsset), channels: toAsset.file.channels === 1 ? 1 : 2, analysisMs: 0, at});
      const map = this.voiceMap(from);
      const set = generateCandidates({from: {dossier: dossierA, grid: gridA, frames: map.nativeFrames},
        to: {dossier: dossierB, grid: gridB, frames: toRecording.buffer.length}, sampleRate: rate, earliestFrame: map.earliestNative(),
        ...(this.djSettings ? {settings: {...(this.djSettings.planner.allowedRecipeKeys ? {allowedRecipeKeys: this.djSettings.planner.allowedRecipeKeys} : {}), ...(this.djSettings.planner.maxStretch !== undefined ? {maxStretch: this.djSettings.planner.maxStretch} : {})}} : {})});
      const scored = set.candidates.map(spec => ({spec, model: modelScore(spec, {from: dossierA, to: dossierB, sampleRate: rate,
        fromBarFrames: gridA.barFrames, toBarFrames: gridB.barFrames, previousFamily: this.lastFamily})}));
      const table = buildTable({fromId: fromSet.asset.id, toId: toAsset.id, fromSha256: fromSet.asset.file.sha256, toSha256: toAsset.file.sha256,
        versions: {candidates: ENGINE_CANDIDATES_VERSION, model: ENGINE_MODEL_VERSION, search: PAIR_SEARCH_VERSION, dossier: dossierA.key.analysis}},
      scored, set.candidates.length);
      job.ctx = {analysisA, analysisB, toAsset, toRecording, gridA, generated: set.candidates.length};
      const search = new PairSearch<KeptPlan>(table, {
        check: (candidate, signal) => this.checkCandidate(job, candidate, signal),
        earliestFrame: () => map.earliestNative(),
        now: nowMs,
      });
      job.search = search; job.phase = 'searching';
      await search.start();
      if (!live()) return;
      const p = search.progress();
      job.phase = p.state === 'cancelled' ? 'halted' : 'done';
      this.journal(job, 'search-finished', `Pair search ${p.state}: ${p.checkedPlans} checked plans, ${p.rendered} rendered, ${table.searched.modelScored} modelled, ${p.ms} ms` +
        `${p.medianCheckMs !== null ? `, median ${p.medianCheckMs} ms per render+check` : ''}.`);
    } catch (error) {
      if (!live()) return;
      job.phase = 'failed'; job.reason = error instanceof Error ? error.message : String(error);
      this.journal(job, 'search-finished', `Pair search unavailable: ${job.reason}`);
    }
  }

  /** Materialise one candidate exactly as Next would (plan, render, loop) and pre-check it. Never schedules. */
  private checkCandidate(job: PairJob, candidate: ScoredCandidate, signal: AbortSignal): Promise<CheckOutcome<KeptPlan>> {
    const spec = candidate.spec;
    return this.checkExact(job.voice, job.ctx!, {recipe: spec.recipe, exitBar: spec.exit.bar, entryFrame: spec.entry.frame, bars: spec.overlapBars, lastRung: spec.lastRung}, signal);
  }
  /** One exact candidate (pair search or EMF-S23 pin) through the exact-candidate planner call, rendered and pre-checked. */
  private async checkExact(voice: Voice, ctx: {readonly analysisA: MixAnalysis; readonly analysisB: MixAnalysis; readonly toAsset: AudioAsset; readonly toRecording: DecodedRecording},
    exact: {readonly recipe: string; readonly exitBar: number; readonly entryFrame: number | null; readonly bars: number | null; readonly lastRung: boolean},
    signal: AbortSignal): Promise<CheckOutcome<KeptPlan>> {
    const map = this.voiceMap(voice), rate = this.clock.sampleRate;
    const {analysisA, analysisB, toAsset, toRecording} = ctx;
    const t0 = nowMs();
    const choice = chooseSetTransition({
      from: {asset: map.fromSet.asset, analysis: analysisA, frames: map.nativeFrames, structure: analysisA.songStructure ?? null},
      to: {asset: toAsset, analysis: analysisB, frames: toRecording.buffer.length, channels: toRecording.buffer.numberOfChannels},
      sampleRate: rate, earliestFrame: map.earliestNative(), boundary: {bars: 4, anchorBar: 0},
      options: {fromLevelGain: map.outgoing.levelGain}, ...this.plannerSettings(),
      candidate: {recipe: exact.recipe, exitBar: exact.exitBar, entryFrame: exact.entryFrame, bars: exact.bars, lastRung: exact.lastRung}});
    if (choice.kind === 'unavailable') return {status: 'refused', reason: choice.reason};
    const fail = (error: unknown): CheckOutcome<KeptPlan> => {
      if (signal.aborted) throw error;
      return {status: 'unavailable', reason: error instanceof Error ? error.message : String(error), renderMs: Math.round(nowMs() - t0)};
    };
    let prepared: PreparedSet, loopBuffer: AudioBuffer | undefined;
    try {
      prepared = await this.prepareSetIncoming(choice, toRecording, analysisA, analysisB, signal);
      if (prepared.plan.kind === 'mix') loopBuffer = await prepareOutgoingLoop(this.context, map.outgoing.nativeRecording, prepared.plan, map.outgoing.levelGain, signal, this.mixRuntime);
      // Engine increment 7: a drum-loop bridge or reverb tail plays its deterministic outgoing render from A's effect.
      else if (prepared.plan.bridge?.outgoing) loopBuffer = await prepareBridgeOutgoing(this.context, map.outgoing.nativeRecording, prepared.plan, map.outgoing.levelGain, signal);
    } catch (error) { return fail(error); }
    const at = map.atFor(prepared.plan), effect = at.frame - map.delayFor(prepared.plan) - prepared.plan.preRollFrames;
    if (effect < this.clock.currentFrame + this.leadFrames) return {status: 'unavailable', reason: 'The exit passed while the candidate was prepared.', renderMs: Math.round(nowMs() - t0)};
    const aNeeds = prepared.plan.automation.outgoing.durationFrames - prepared.plan.preRollFrames;
    if (map.toBuffer(prepared.plan.fromExitFrame) + aNeeds > map.outgoing.playbackFrames || prepared.entryFrame + prepared.plan.overlapFrames > prepared.incoming.buffer.length)
      return {status: 'unavailable', reason: 'Not enough audio for this handover.', renderMs: Math.round(nowMs() - t0)};
    const renderMs = Math.round(nowMs() - t0), t1 = nowMs();
    const report = await this.mixPrecheck!({plan: prepared.plan, from: map.outgoing.nativeRecording, to: toRecording, incoming: prepared.incoming,
      entryFrame: prepared.entryFrame, fromGain: map.outgoing.levelGain, ...(loopBuffer ? {loopBuffer} : {}),
      analysis: {from: gridAlignedAnalysis(analysisA, choice.fromGrid), to: gridAlignedAnalysis(analysisB, choice.toGrid)},
      fromPlayback: map.playbackAt(effect)}, signal);
    return {status: report.status, reason: report.reason, evaluation: report.evaluation,
      prepared: {choice, prepared, ...(loopBuffer ? {loopBuffer} : {}), report}, heavy: prepared.incoming !== toRecording || !!loopBuffer,
      effectFrame: prepared.plan.fromExitFrame - prepared.plan.preRollFrames, renderMs, checkMs: Math.round(nowMs() - t1)};
  }

  /** Native/buffer/clock mappings of one playing set voice (shared by Next and the pair search). */
  private voiceMap(from: Voice) {
    const outgoing = from.source as RecordedSource, fromSet = from.set!, rate = this.clock.sampleRate;
    const nativeFrames = outgoing.nativeRecording.buffer.length;
    const mapped = this.entryVoiceMap(from, outgoing, fromSet, nativeFrames);
    // The song's original entry in native frames: the Auto 'entry' boundary anchor survives playhead moves.
    const entryNative = mapped.toNative(fromSet.offset);
    const delayFor = (plan: ChosenSet['plan']): number => 'entryDelayFrames' in plan ? plan.entryDelayFrames ?? 0 : 0;
    const base = outgoing.segmentBases.at(-1);
    if (!base) {
      return {outgoing, fromSet, nativeFrames, ...mapped, entryNative, delayFor,
        atFor: (plan: ChosenSet['plan']): ClockStamp => this.clock.stamp(mapped.clockAt(plan.fromExitFrame) + delayFor(plan)),
        playbackAt: (effect: number) => ({recording: outgoing.recording, entryFrame: fromSet.offset, elapsedFrames: effect - from.start.at.frame})};
    }
    // S22: after a playhead move the voice plays native PCM at unity from its latest anchor; "buffer" frames are
    // native frames. Nothing may be planned before the move's splice has finished.
    const splice = outgoing.pendingSegment ? outgoing.pendingSegment.end - outgoing.pendingSegment.at : 0;
    // S22 increment 2b: a handover (its pre-roll included) is planned no earlier than 2 s after a loop's exit splice.
    const loop = outgoing.loopState, floor = Math.max(base.clock + splice, loop ? loop.exitEnd + 2 * rate : -Infinity);
    const bufferAt = (clockFrame: number): number => base.native + Math.max(clockFrame, floor) - base.clock;
    return {outgoing, fromSet, nativeFrames, toNative: (b: number): number => b, toBuffer: (n: number): number => n, bufferAt,
      earliestNative: (): number => bufferAt(this.clock.currentFrame + this.leadFrames + 2 * rate), entryNative, delayFor,
      atFor: (plan: ChosenSet['plan']): ClockStamp => this.clock.stamp(base.clock + plan.fromExitFrame - base.native + delayFor(plan)),
      // Context only (the pre-check validates it): the native recording from the anchor.
      playbackAt: (effect: number) => ({recording: outgoing.nativeRecording, entryFrame: base.native, elapsedFrames: effect - base.clock})};
  }

  /** The entry-time mapping of a set voice (before any playhead move). */
  private entryVoiceMap(from: Voice, outgoing: RecordedSource, fromSet: NonNullable<Voice['set']>, nativeFrames: number) {
    const rate = this.clock.sampleRate;
    const toNative = (bufferFrame: number): number => outgoing.nativeRate ? outgoing.nativeFrameAtClock(from.start.at.frame + bufferFrame - fromSet.offset) : fromSet.nativeJoin && bufferFrame >= fromSet.nativeJoin.outputFrame
      ? fromSet.nativeJoin.sourceFrame + bufferFrame - fromSet.nativeJoin.outputFrame
      : fromSet.mapping ? (fromSet.sourceStartFrame ?? 0) + sourceFrameAtOutput(fromSet.mapping, bufferFrame) : bufferFrame;
    const toBuffer = (nativeFrame: number): number => outgoing.nativeRate ? nativeFrame : fromSet.nativeJoin && nativeFrame >= fromSet.nativeJoin.sourceFrame
      ? fromSet.nativeJoin.outputFrame + nativeFrame - fromSet.nativeJoin.sourceFrame
      : fromSet.mapping ? outputFrameAtSource(fromSet.mapping, nativeFrame - (fromSet.sourceStartFrame ?? 0)) : nativeFrame;
    const bufferAt = (clockFrame: number): number => fromSet.offset + clockFrame - from.start.at.frame;
    const settledNative = fromSet.nativeJoin?.sourceFrame ?? (fromSet.mapping?.returnToOriginal
      ? sourceFrameAtOutput(fromSet.mapping, fromSet.mapping.returnToOriginal.afterFrames + fromSet.mapping.returnToOriginal.rampFrames)
      : fromSet.mapping ? nativeFrames : 0);
    // Native A frame now, and the earliest native A frame with a two-second preparation allowance.
    const earliestNative = (): number => Math.max(settledNative, toNative(fromSet.offset),
      toNative(bufferAt(this.clock.currentFrame + this.leadFrames + 2 * rate)));
    const clockAt = (nativeFrame: number): number => outgoing.nativeRate ? outgoing.clockFrameAtNative(nativeFrame) :
      from.start.at.frame + toBuffer(nativeFrame) - fromSet.offset;
    return {toNative, toBuffer, bufferAt, earliestNative, clockAt};
  }

  /** Ladder window for one Next request: from the earliest frame to 8 bars past the requested boundary. */
  private engineWindow(job: PairJob, boundary: SetBoundary, map: ReturnType<SmallPlayer['voiceMap']>): LadderWindow {
    const grid = job.ctx!.gridA, earliest = map.earliestNative();
    const anchorBar = boundary.anchor === 'song' ? 0 : Math.max(0, Math.round((map.entryNative - downbeatAt(grid, 0)) / grid.barFrames));
    const first = nextBoundary(grid, anchorBar, boundary.bars, earliest);
    const wait = this.djSettings?.effective.waitBars ?? SET_WAIT_LIMIT_BARS;
    const level = this.djSettings?.effective.explore.level;
    return {earliestFrame: earliest, firstBar: first.bar, lastBar: first.bar + wait,
      ...(level && level !== 'dj' ? {exploreWeight: (key: string) => exploreWeight(level, key)} : {})};
  }

  /** The plan record's engine field for one committed handover. */
  private engineRecord(job: PairJob | null, rung: LadderRung, pick: {candidate: ScoredCandidate; alternatives: readonly ScoredCandidate[]} | null,
    shadow: LadderPick | null | undefined, chosenRecipeKey: string, unsure: readonly string[]): EngineRecord {
    const p = job?.search?.progress() ?? null, t = job?.search?.table ?? null;
    const shadowRecord = shadow === undefined ? {} : {shadow: {rung: shadow ? shadow.rung : null, candidate: shadow ? candidateRecord(shadow.candidate) : null,
      sameRecipe: shadow ? shadow.candidate.spec.recipe === chosenRecipeKey : null}};
    return {version: ENGINE_RECORD_VERSION, mode: this.pairSearchMode, rung, badge: rung === 'L0' || rung === 'L1' ? 'checked' : 'fallback',
      table: t && p ? {generated: t.searched.generated, modelScored: t.searched.modelScored, rendered: t.searched.rendered, checkedPlans: p.checkedPlans,
        slots: p.slots, ms: t.searched.ms, complete: t.complete, medianCheckMs: p.medianCheckMs, state: p.state} : null,
      ...(pick ? {candidate: candidateRecord(pick.candidate, true), alternatives: pick.alternatives.slice(0, 3).map(c => candidateRecord(c))} : {}),
      ...shadowRecord,
      versions: {candidates: ENGINE_CANDIDATES_VERSION, model: ENGINE_MODEL_VERSION, search: PAIR_SEARCH_VERSION, ladder: ENGINE_LADDER_VERSION},
      unsure: unsure.slice(0, 16).map(u => u.slice(0, 240))};
  }

  /** Whole-song B analysis, bounded by a deadline so Next never waits on new analysis for long. */
  private incomingAnalysis(recording: DecodedRecording, signal: AbortSignal): Promise<SongAnalysisResult> {
    const task = this.analyses.analyzeSong(recording, this.mixRuntime);
    task.catch(() => undefined);
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(new Error('Mix preparation cancelled.')); return; }
      const timer = setTimeout(() => { cleanup(); resolve({ok: false,
        reason: 'Whole-song analysis of B is still running; a bounded non-cut handover is used (analysis continues for later).'}); },
      SET_SONG_ANALYSIS_DEADLINE_MS);
      const abort = (): void => { cleanup(); reject(new Error('Mix preparation cancelled.')); };
      const cleanup = (): void => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
      signal.addEventListener('abort', abort, {once: true});
      task.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    });
  }

  /**
   * S18: schedule the playing set song → `targetId` at the requested bar boundary. Order:
   * analyzed blend, analyzed cut, then a route-free crossfade or clean cut. Never consults an
   * authored route. Preparation happens before commit; nothing is started by a timer.
   */
  async scheduleMixTo(targetId: string, boundary: SetBoundary = {bars: 4, anchor: 'song'}, options: MixPlannerOptions = {}): Promise<void> {
    options = {...options};
    requireAudio(this.routeFree, 'Set transitions need a set pack.');
    requireAudio(SET_BOUNDARY_BARS.includes(boundary.bars) && (boundary.anchor === 'song' || boundary.anchor === 'entry'),
      'Unsupported set boundary.');
    boundary = {...boundary};
    this.settleCompletedTransition();
    requireAudio(this.voices.length === 1 && !this.plan, 'Play a set song first. Only one transition can be scheduled.');
    const from = this.voices[0]!;
    requireAudio(from.source instanceof RecordedSource && from.set, 'A set transition starts from a set song.');
    const outgoing = from.source, fromSet = from.set;
    const toAsset = this.setSongs().find(a => a.id === targetId);
    requireAudio(toAsset, `Unknown set song ${targetId}.`);
    requireAudio(toAsset.id !== fromSet.asset.id, 'Choose a different song than the one playing.');
    requireAudio(eligibleForPlayback(toAsset, this.loaded.allowFixtures, this.loaded.allowUnreviewed), 'Song is not eligible.');
    const operation = this.operation, transitionOperation = this.transitionOperation;
    const controller = new AbortController();
    this.mixAbort?.abort(); this.mixAbort = controller;
    this.mix = {phase: 'preparing', reason: 'Decoding and analyzing the next song; no transition is scheduled.', summary: null};
    const current = (): boolean => operation === this.operation && transitionOperation === this.transitionOperation &&
      !controller.signal.aborted && this.voices.length === 1 && this.voices[0] === from;
    const rate = this.clock.sampleRate;
    let incoming: RecordedSource | null = null;
    try {
      this.retainSetSongs([targetId]);
      const nativeFrames = outgoing.nativeRecording.buffer.length;
      const requestedGrid = setBarGrid(fromSet.asset, null, rate);
      const currentBuffer = fromSet.offset + this.clock.currentFrame + this.leadFrames + 2 * rate - from.start.at.frame;
      const currentNative = outgoing.segmentBases.length ? this.voiceMap(from).bufferAt(this.clock.currentFrame + this.leadFrames + 2 * rate) : outgoing.nativeRate ? outgoing.nativeFrameAtClock(this.clock.currentFrame + this.leadFrames + 2 * rate) : fromSet.nativeJoin && currentBuffer >= fromSet.nativeJoin.outputFrame
        ? fromSet.nativeJoin.sourceFrame + currentBuffer - fromSet.nativeJoin.outputFrame
        : fromSet.mapping ? (fromSet.sourceStartFrame ?? 0) + sourceFrameAtOutput(fromSet.mapping, currentBuffer) : currentBuffer;
      const entryNative = fromSet.mapping ? (fromSet.sourceStartFrame ?? 0) + sourceFrameAtOutput(fromSet.mapping, fromSet.offset) : fromSet.offset;
      const requestedAnchor = boundary.anchor === 'song' ? 0 : Math.max(0,
        Math.round((entryNative - downbeatAt(requestedGrid, 0)) / requestedGrid.barFrames));
      const targetBar = nextBoundary(requestedGrid, requestedAnchor, boundary.bars, currentNative).bar;
      // Roughly half a window of real context before the likely exit, aligned to the requested
      // grid. The measured window is rebound to native coordinates; its start is never bar 1.
      const contextBars = Math.max(4, 4 * Math.floor(SONG_ANALYSIS_WINDOW.seconds * rate / requestedGrid.barFrames / 8));
      const analysisStart = Math.min(nativeFrames - 1, Math.max(0, downbeatAt(requestedGrid, Math.max(0, targetBar - contextBars))));
      // Pair search (pair-search@1): this pair's table, when the background search ran for exactly this voice and song.
      // The search stops here (the handover owns the CPU); its table and kept audio stay for this decision.
      const job = this.pairJob && this.pairJob.voice === from && this.pairJob.targetId === targetId && this.pairJob.ctx && this.pairJob.search ? this.pairJob : null;
      if (this.pairJob && !job) this.cancelPairSearch('a handover was requested before the pair search had a table');
      if (job) { job.search!.halt(); job.abort.abort(); job.phase = 'halted'; }
      const ownerChoice = !!options.recipe && options.recipe !== 'auto' || !!options.choreography;
      const explore = this.explore ? {seed: this.explore.next} : null;
      // Engine increment 6: the explore cap decides explore (priors ignored) or learned (bounded term) for this handover.
      // Owner choices and players without booth settings keep the earlier behaviour and record no learning field.
      const selection: SelectionKind | null = this.djSettings && !ownerChoice ? selectionFor(this.learning.history, this.djSettings.effective.learning, !!explore) : null;
      const priors = this.learning.snapshot;
      const learnedMenus = new Map<number, {keys: readonly string[]; chances: readonly number[]; terms: readonly number[]}>();
      const menuLearner = selection === 'learned' ? (keys: readonly string[], weights: readonly number[],
        choices: readonly Exclude<SetTransitionChoice, {kind: 'unavailable'}>[], seed: number, attempt: number) => {
        const m = learnedMenuWeights(priors, choices.map((c, i) => descriptorOfChoice(keys[i]!, c)), weights, seed, attempt);
        learnedMenus.set(attempt, {keys, chances: m.chances, terms: m.terms});
        return {weights: m.weights, why: `Learning (${LEARNING_POLICY.version}, prior ${priors.hash}, ${priors.source.ratings} rated plans): each menu weight moved by at most ±${Math.round(LEARNING_POLICY.bound * 100)}% by one seeded Thompson draw; listening NOT TESTED.`};
      } : undefined;
      let learnedL0: {ranked: readonly ScoredCandidate[]; ranking: LearnedRanking} | null = null;
      const engineLive = this.pairSearchMode === 'live' && !!job && !ownerChoice;
      const startA = () => {
        const task = this.analyses.analyze(outgoing.nativeRecording, this.mixRuntime, controller.signal, analysisStart);
        // An early return below must not leave this started analysis as an unhandled rejection.
        task.catch(() => undefined);
        return task;
      };
      // EMF-S23: an active pin for this exact audio pair (never over an owner's own recipe choice).
      const pin: TransitionPin | null = !ownerChoice && this.pinLookup ? this.pinLookup(fromSet.asset.file.sha256, toAsset.file.sha256) : null;
      // Live mode (and a pin) skips the A window analysis unless the ladder has to serve this request.
      let fromAnalysis = engineLive || pin ? null : startA();
      const toRecording = await this.decodeSetSong(targetId);
      if (!current()) return;
      const map = this.voiceMap(from);
      const {toBuffer, earliestNative} = map;
      let choice!: SetTransitionChoice;
      let prepared!: PreparedSet, at!: ClockStamp, loopBuffer: AudioBuffer | undefined, precheck: PrecheckReport | null = null;
      const failedChecks: {recipe: string; reason: string}[] = [];
      const delayFor = (): number => map.delayFor(prepared.plan);
      const atFor = (): ClockStamp => map.atFor(prepared.plan);
      // Ladder (engine-ladder@1): L0 checked plan from the table, L1 best modelled candidate with one pre-check,
      // then the existing policy ladder (L2) ending in the shortest layered entry (L3); a cut only when the owner chose it (L4).
      let engine: {rung: 'L0' | 'L1'; candidate: ScoredCandidate; alternatives: readonly ScoredCandidate[]} | null = null;
      let shadow: LadderPick | null | undefined;
      const unsure: string[] = [];
      // EMF-S23: the pinned candidate goes first, through the same exact-candidate call and pre-check as the pair search.
      let pinUsed: TransitionPin | null = null;
      if (pin) {
        this.mix = {phase: 'preparing', summary: null, reason: 'Checking the pinned handover for this pair…'};
        const refuse = (reason: string): void => {
          failedChecks.push({recipe: `pinned ${pin.key}`.slice(0, 120), reason: reason.slice(0, 240)});
          unsure.push(`The pinned handover (${TRANSITION_PINS_POLICY}) could not be used: ${reason}`.slice(0, 240));
        };
        if (!this.mixPrecheck) refuse('no evaluator pre-check is available here, so it was not scheduled');
        else if (pin.sampleRate !== rate) refuse(`it was pinned at ${pin.sampleRate} Hz and this output runs at ${rate} Hz`);
        else {
          const [a, b] = job ? [{ok: true as const, analysis: job.ctx!.analysisA}, {ok: true as const, analysis: job.ctx!.analysisB}]
            : await Promise.all([this.analyses.analyzeSong(outgoing.nativeRecording, this.mixRuntime), this.analyses.analyzeSong(toRecording, this.mixRuntime)]);
          if (!current()) return;
          if (!a.ok || !b.ok) refuse('whole-song analysis is not available for this pair');
          else {
            const out: CheckOutcome<KeptPlan> = await this.checkExact(from, {analysisA: a.analysis, analysisB: b.analysis, toAsset, toRecording}, pin.candidate, controller.signal)
              .catch(error => {
                if (!current()) throw error;
                return {status: 'unavailable' as const, reason: error instanceof Error ? error.message : String(error)};
              });
            if (!current()) return;
            const kept = out.prepared;
            const plan = kept?.prepared.plan;
            const fits = !!kept && !!plan && map.atFor(plan).frame - map.delayFor(plan) - plan.preRollFrames >= this.clock.currentFrame + this.leadFrames &&
              map.toBuffer(plan.fromExitFrame) + plan.automation.outgoing.durationFrames - plan.preRollFrames <= outgoing.playbackFrames &&
              kept.prepared.entryFrame + plan.overlapFrames <= kept.prepared.incoming.buffer.length;
            if ((out.status === 'pass' || out.status === 'warn') && kept && fits) {
              choice = kept.choice; prepared = kept.prepared; loopBuffer = kept.loopBuffer; precheck = kept.report; at = map.atFor(prepared.plan);
              pinUsed = pin;
              unsure.push(`Pinned handover (${TRANSITION_PINS_POLICY}) ${pin.key} used; the pair search and the ladder were not consulted.`);
            } else refuse(out.status === 'refused' ? `planner refused: ${out.reason}` : !fits && (out.status === 'pass' || out.status === 'warn')
              ? 'its exit is no longer ahead of the playhead or the audio does not cover it' : `pre-check ${out.status.toUpperCase()}: ${out.reason}`);
          }
        }
      }
      if (pinUsed) { /* EMF-S23: the pinned plan is already prepared and checked. */ }
      else if (job && !ownerChoice && this.pairSearchMode !== 'off') {
        const search = job.search!, window = this.engineWindow(job, boundary, map);
        // A kept plan is usable only while its effect is still ahead of the clock and the audio still covers it.
        const usable = (kept: KeptPlan): boolean => {
          const plan = kept.prepared.plan, effect = map.atFor(plan).frame - map.delayFor(plan) - plan.preRollFrames;
          return effect >= this.clock.currentFrame + this.leadFrames &&
            map.toBuffer(plan.fromExitFrame) + plan.automation.outgoing.durationFrames - plan.preRollFrames <= outgoing.playbackFrames &&
            kept.prepared.entryFrame + plan.overlapFrames <= kept.prepared.incoming.buffer.length;
        };
        const eligible = (c: ScoredCandidate): boolean => { const kept = search.preparedFor(c.spec.id); return !!kept && usable(kept); };
        if (this.pairSearchMode === 'shadow') shadow = pickChecked(search, {...window, explore, eligible});
        else {
          const ctxJob = job.ctx!;
          const learnAdjust = selection === 'learned' && explore ? (ranked: readonly ScoredCandidate[]): readonly number[] => {
            const band = tempoGapPolicy(ctxJob.gridA.bpm, setBarGrid(ctxJob.toAsset, ctxJob.analysisB, rate).bpm, {beatConfident: true},
              this.djSettings?.effective.maxStretch ?? 0.15).band;
            const ranking = learnedRanking(priors, ranked.map(c => descriptorOfCandidate(c, band)), ranked.map(c => c.final ?? 0), explore.seed);
            learnedL0 = {ranked, ranking};
            return ranking.adjustments;
          } : undefined;
          const pick = pickChecked(search, learnAdjust ? {...window, explore: null, eligible, learnAdjust} : {...window, explore, eligible});
          if (pick) {
            const kept = search.preparedFor(pick.candidate.spec.id)!;
            choice = pick.menu ? {...kept.choice, menu: pick.menu} : kept.choice;
            prepared = kept.prepared; loopBuffer = kept.loopBuffer; precheck = kept.report; at = map.atFor(prepared.plan);
            engine = {rung: 'L0', candidate: pick.candidate, alternatives: pick.alternatives};
          } else {
            unsure.push('No checked plan from the pair search was usable inside the wait window.');
            const c = pickModelled(search, window);
            if (c) {
              this.mix = {phase: 'preparing', summary: null, reason: 'Checking the best modelled handover candidate…'};
              const out: CheckOutcome<KeptPlan> = await this.checkCandidate(job, c, controller.signal).catch(error => {
                if (!current()) throw error;
                return {status: 'unavailable' as const, reason: error instanceof Error ? error.message : String(error)};
              });
              if (!current()) return;
              const kept = out.prepared;
              c.reason = out.reason;
              if ((out.status === 'pass' || out.status === 'warn') && kept && usable(kept)) {
                c.status = out.status === 'pass' ? 'checked-pass' : 'checked-warn'; c.final = c.model.score;
                choice = kept.choice; prepared = kept.prepared; loopBuffer = kept.loopBuffer; precheck = kept.report; at = map.atFor(prepared.plan);
                engine = {rung: 'L1', candidate: c, alternatives: []};
              } else {
                c.status = 'rejected';
                failedChecks.push({recipe: c.spec.key.slice(0, 120), reason: out.status === 'refused' ? `planner refused: ${out.reason}` : `L1 pre-check ${out.status.toUpperCase()}: ${out.reason}`});
                unsure.push('The best modelled candidate did not pass its pre-check; the policy ladder was used.');
              }
            } else unsure.push('No modelled candidate inside the wait window.');
          }
        }
      } else if (this.pairSearchMode !== 'off' && !ownerChoice) unsure.push('The pair search had no table for this pair yet.');
      if (!engine && !pinUsed) {
        fromAnalysis ??= startA();
        const [a, b] = await Promise.all([fromAnalysis, this.incomingAnalysis(toRecording, controller.signal)]);
        if (!current()) return;
        const analysisA = a.ok ? a.analysis : null, analysisB = b.ok ? b.analysis : null;
        const grid = setBarGrid(fromSet.asset, analysisA, rate);
        const anchorBar = boundary.anchor === 'song' ? 0 : Math.max(0,
          Math.round((map.entryNative - downbeatAt(grid, 0)) / grid.barFrames));
        // S21: candidates are tried in policy order; a render, deadline or pre-check rejection excludes
        // that recipe and the next candidate is prepared. Nothing is scheduled until one passes.
        const exclude: string[] = [];
        // Part B: A's whole-song structure when its merged analysis already settled (A was the previous B).
        const structureA = this.analyses.settledSong(fromSet.asset, rate)?.songStructure ?? null;
        // Owner decision (A), 2026-11-16: the final attempt plans only the ladder's last rung (shortest layered entry).
        const choose = (allowBlend: boolean, lastRung = false): SetTransitionChoice => chooseSetTransition({
          from: {asset: fromSet.asset, analysis: analysisA, frames: map.nativeFrames, structure: structureA},
          to: {asset: toAsset, analysis: analysisB, frames: toRecording.buffer.length,
            channels: allowBlend ? toRecording.buffer.numberOfChannels : Number.MAX_SAFE_INTEGER},
          sampleRate: rate, earliestFrame: earliestNative(), boundary: {bars: boundary.bars, anchorBar},
          options: {...options, fromLevelGain: outgoing.levelGain}, exclude, ...(explore ? {explore} : {}), ...(lastRung ? {lastRung} : {}), ...this.plannerSettings(),
          ...(menuLearner ? {menuLearner} : {})});
        // When every ordinary candidate is used up, the last rung is still tried before giving up.
        const chooseOrLastRung = (allowBlend: boolean, lastRung = false): SetTransitionChoice => {
          const picked = choose(allowBlend, lastRung);
          return picked.kind === 'unavailable' && !lastRung ? choose(allowBlend, true) : picked;
        };
        if (!analysisB && !b.ok) this.mix = {phase: 'preparing', summary: null, reason: b.reason};
        choice = chooseOrLastRung(true);
        let lastRejected: PrecheckReport | null = null, unavailableRetried = false;
        for (let attempt = 1; ; attempt++) {
          if (choice.kind === 'unavailable') {
            const reason: string = lastRejected ? precheckLabel(lastRejected) + '. No other handover candidate passed; the playing song is unchanged.' : choice.reason;
            this.mix = {phase: 'unavailable', reason, summary: null, ...(lastRejected ? {precheck: lastRejected} : {})};
            requireAudio(false, reason);
          }
          prepared = await this.prepareSetIncoming(choice, toRecording, analysisA, analysisB, controller.signal)
            .catch(async error => {
              if (!current()) throw error;
              // A failed blend render falls back to native B; nothing has been scheduled yet.
              choice = choose(false);
              if (choice.kind === 'unavailable') throw error;
              return this.prepareSetIncoming(choice, toRecording, analysisA, analysisB, controller.signal);
            });
          if (!current()) return;
          at = atFor();
          if (at.frame - delayFor() - prepared.plan.preRollFrames < this.clock.currentFrame + this.leadFrames) {
            // Preparation outlasted its allowance: re-choose a later bar with native B (no re-render).
            choice = choose(false);
            requireAudio(choice.kind !== 'unavailable', 'The set transition missed its audio-clock deadline and no later bar remains.');
            prepared = await this.prepareSetIncoming(choice, toRecording, analysisA, analysisB, controller.signal);
            if (!current()) return;
            at = atFor();
          }
          loopBuffer = undefined;
          try {
            // A finite loop or (Part B) the dual tempo ramp's WSOLA outgoing render replaces A at its effect frame.
            if (prepared.plan.kind === 'mix') loopBuffer = await prepareOutgoingLoop(this.context, outgoing.nativeRecording, prepared.plan, outgoing.levelGain, controller.signal, this.mixRuntime);
            // Engine increment 7: a drum-loop bridge or reverb tail plays its deterministic outgoing render from A's effect.
            else if (prepared.plan.bridge?.outgoing) loopBuffer = await prepareBridgeOutgoing(this.context, outgoing.nativeRecording, prepared.plan, outgoing.levelGain, controller.signal);
          } catch (error) {
            if (!current()) throw error;
            if (prepared.plan.kind === 'mix' && prepared.plan.outgoingStretch || prepared.plan.kind === 'route-free' && prepared.plan.bridge) {
              // Part B: a refused outgoing ramp excludes that parameterisation; the next candidate is prepared.
              const failed = transitionSignature(prepared.plan, (choice as Exclude<SetTransitionChoice, {kind: 'unavailable'}>).exitBar);
              exclude.push(failed);
              failedChecks.push({recipe: failed, reason: `outgoing tempo ramp unavailable: ${error instanceof Error ? error.message : String(error)}`});
              choice = choose(true);
              continue;
            }
            choice = choose(false);
            requireAudio(choice.kind !== 'unavailable', 'Loop preparation failed and no native fallback boundary remains.');
            prepared = await this.prepareSetIncoming(choice, toRecording, analysisA, analysisB, controller.signal);
            at = atFor();
          }
          if (loopBuffer && at.frame - delayFor() - prepared.plan.preRollFrames < this.clock.currentFrame + this.leadFrames) {
            choice = choose(false);
            requireAudio(choice.kind !== 'unavailable', 'Finite loop missed S and no native fallback boundary remains.');
            prepared = await this.prepareSetIncoming(choice, toRecording, analysisA, analysisB, controller.signal);
            at = atFor(); loopBuffer = undefined;
          }
          if (!current()) return;
          const candidate = prepared.plan;
          const effectFrame = at.frame - delayFor() - candidate.preRollFrames;
          requireAudio(effectFrame >= this.clock.currentFrame + this.leadFrames, 'The set transition missed its audio-clock deadline.');
          const candidateExit = toBuffer(candidate.fromExitFrame);
          // The outgoing deck consumes A for its whole automation, measured from the effect (exit minus pre-roll).
          const aNeeds = candidate.automation.outgoing.durationFrames - candidate.preRollFrames;
          requireAudio(candidateExit + aNeeds <= outgoing.playbackFrames &&
            prepared.entryFrame + candidate.overlapFrames <= prepared.incoming.buffer.length,
          'The set transition does not have enough audio for its handover.');
          const report = await this.checkSelectedMix({plan: candidate, from: outgoing.nativeRecording, to: toRecording,
            incoming: prepared.incoming, entryFrame: prepared.entryFrame, fromGain: outgoing.levelGain,
            ...(loopBuffer ? {loopBuffer} : {}), analysis: {from: gridAlignedAnalysis(analysisA, (choice as Exclude<SetTransitionChoice, {kind: 'unavailable'}>).fromGrid), to: gridAlignedAnalysis(analysisB, (choice as Exclude<SetTransitionChoice, {kind: 'unavailable'}>).toGrid)},
            fromPlayback: map.playbackAt(effectFrame)},
          controller.signal, current, attempt < SET_CANDIDATE_ATTEMPTS, !unavailableRetried);
          if (!current()) return;
          if (report !== false) {
            if (effectFrame >= this.clock.currentFrame + this.leadFrames) { precheck = report; break; }
            // S21 (2026-11-16): the check passed but outlasted the plan's audio-clock deadline (explore draws
            // often plan the earliest bar with a longer recipe). That exact parameterisation is excluded and a
            // later bar is chosen AND pre-checked again; nothing unchecked is scheduled. Recorded in rejected[].
            requireAudio(attempt < SET_CANDIDATE_ATTEMPTS, 'The checked set transition missed its audio-clock deadline. Request Next again.');
            const late = transitionSignature(candidate, (choice as Exclude<SetTransitionChoice, {kind: 'unavailable'}>).exitBar);
            exclude.push(late);
            failedChecks.push({recipe: late, reason: 'pre-check passed after the audio-clock deadline; re-chosen at a later bar'});
            choice = chooseOrLastRung(true, attempt + 1 >= SET_CANDIDATE_ATTEMPTS);
            continue;
          }
          lastRejected = this.mix?.precheck ?? null;
          if (lastRejected?.status === 'unavailable') unavailableRetried = true;
          // S21: exclude this parameterisation only (recipe + boundary + overlap + choreography), not its whole recipe family.
          const failedSignature = transitionSignature(candidate, (choice as Exclude<SetTransitionChoice, {kind: 'unavailable'}>).exitBar);
          exclude.push(failedSignature);
          if (lastRejected) failedChecks.push({recipe: failedSignature, reason: precheckLabel(lastRejected)});
          choice = chooseOrLastRung(true, attempt + 1 >= SET_CANDIDATE_ATTEMPTS);
        }
      }
      const plan = prepared.plan;
      const effect = this.clock.stamp(at.frame - delayFor() - plan.preRollFrames);
      const exitBuffer = toBuffer(plan.fromExitFrame);
      if (!current()) return;
      requireAudio(effect.frame >= this.clock.currentFrame + this.leadFrames,
        'The checked set transition missed its audio-clock deadline. Request Next again.');
      const deck: DeckId = fromSet.deck === 'a' ? 'b' : 'a';
      incoming = new RecordedSource(this.context, prepared.incoming, this.deckMixer![deck].input,
        {allowFixtures: this.loaded.allowFixtures, allowUnreviewed: !!this.loaded.allowUnreviewed,
          levelGain: 'levelMatch' in plan ? plan.levelMatch?.toGain ?? 1 : 1, mixer: this.deckMixer![deck].createOwner()});
      await incoming.prepare(this.clock);
      if (!current()) { incoming.release(); incoming = null; return; }
      requireAudio(!this.plan, 'A transition already owns the next boundary.');
      requireAudio(effect.frame >= this.clock.currentFrame + this.leadFrames, 'The set transition missed its audio-clock deadline.');
      const outgoingAutomation = structuredClone(plan.automation.outgoing);
      incoming.scheduleMixStart(at, prepared.entryFrame, plan.automation.incoming);
      // Outgoing A changes last; a refusal releases the prepared B and leaves A unchanged.
      outgoing.transitionMixOut(effect, exitBuffer - plan.preRollFrames, outgoingAutomation,
        {...('nativeRate' in plan && plan.nativeRate ? {rate: plan.nativeRate.outgoing} : {}), ...(loopBuffer ? {loopBuffer} : {})});
      const joinAt = prepared.nativeJoin ? this.clock.stamp(at.frame + prepared.nativeJoin.outputFrame - prepared.entryFrame) : null;
      // The next request may prepare while B returns to native tempo; its voice still owns
      // both the finishing entry and the ahead-scheduled native join.
      const end = this.clock.stamp(Math.max(effect.frame + plan.automation.outgoing.durationFrames,
        at.frame + plan.automation.incoming.durationFrames));
      const picked = choice as Exclude<SetTransitionChoice, {kind: 'unavailable'}>;
      // A clean cut or the last-rung layered entry reached only after measured pre-check FAILs is a fallback, never a plain pass.
      // EMF-S23: an unusable pin is listed in rejected[] but is not a ladder pre-check failure.
      const ladderFails = failedChecks.filter(f => !f.recipe.startsWith('pinned ')).length;
      const lastRungAfterFail = ladderFails > 0 && 'layered' in picked.plan && !!picked.plan.layered?.lastRung;
      const cutAfterFail = ladderFails > 0 && (picked.plan.recipe === 'cut' || picked.plan.recipe === 'fallback-cut') || lastRungAfterFail;
      const fallbackName = lastRungAfterFail ? 'Shortest layered entry (last rung)' : 'Clean cut (last resort)';
      const chosen: typeof picked = failedChecks.length ? {...picked,
        why: [...(picked.why ?? []), ...(cutAfterFail ? [`${fallbackName} reached after ${failedChecks.length} failed pre-check${failedChecks.length > 1 ? 's' : ''}; its own check is not a plain pass.`] : [])],
        rejected: [...(picked.rejected ?? []), ...failedChecks]} : picked;
      // Engine increment 3: the ladder rung is recorded in every mode (off/shadow/live) with the table state.
      const recipeKey = 'layered' in plan && plan.layered ? layeredRecipeKey(plan.layered.style) : plan.recipe;
      const rung: LadderRung = engine?.rung ?? (options.recipe === 'cut' && (plan.recipe === 'cut' || plan.recipe === 'fallback-cut') ? 'L4'
        : 'layered' in plan && plan.layered?.lastRung ? 'L3' : 'L2');
      const engineRec = this.engineRecord(job, rung, engine, this.pairSearchMode === 'shadow' && !ownerChoice ? shadow ?? null : undefined, recipeKey, unsure);
      const ladderWhy = this.pairSearchMode === 'off' ? [] : [`Ladder (${ENGINE_LADDER_VERSION}): ${RUNG_TEXT[rung]}; pair search ${this.pairSearchMode}` +
        `${engineRec.table ? ` (${engineRec.table.checkedPlans} checked plans, ${engineRec.table.rendered} rendered)` : ''}.`,
        ...(engineRec.shadow ? [`Shadow pair search would have chosen ${engineRec.shadow.candidate ? `${engineRec.shadow.candidate.key} (${engineRec.shadow.rung})` : 'nothing (no usable checked plan)'}; the existing path scheduled this one.`] : [])];
      // Engine increment 6: how this plan was selected, its chance and the prior snapshot in force.
      let learningRec: LearningRecord | undefined;
      if (selection && !pinUsed) {
        let desc = descriptorOfChoice(recipeKey, chosen);
        if (engine) desc = {...desc, context: {...descriptorOfCandidate(engine.candidate, desc.context.band ?? null).context, ...desc.context}};
        const menu = chosen.menu;
        let kind: SelectionKind = 'auto', chance = 1, term: number | undefined;
        const l0 = learnedL0 as {ranked: readonly ScoredCandidate[]; ranking: LearnedRanking} | null;
        if (menu) {
          const learned = learnedMenus.get(menu.attempt), i = learned ? learned.keys.indexOf(menu.chosen) : -1;
          if (learned && i >= 0) { kind = 'learned'; chance = learned.chances[i]!; term = learned.terms[i]; }
          else { kind = 'explore'; chance = drawChance(menu.alternatives.map(a => a.weight), menu.alternatives.findIndex(a => a.key === menu.chosen)); }
        } else if (engine?.rung === 'L0' && l0) {
          const i = l0.ranked.indexOf(engine.candidate);
          if (i >= 0) { kind = 'learned'; chance = l0.ranking.chances[i]!; term = l0.ranking.terms[i]; }
        }
        learningRec = learningRecord({selection: kind, seed: kind === 'auto' ? null : explore?.seed ?? null, chance, snapshot: priors, descriptor: desc,
          ...(term !== undefined ? {term} : {})});
      }
      const learnWhy = learningRec ? [`Selection (${LEARNING_POLICY.version}): ${learningRec.selection === 'explore' ? 'explore draw, priors ignored' : learningRec.selection === 'learned' ? `learned draw, bounded term ${learningRec.term ?? 0}` : 'deterministic Auto'}` +
        ` (chance ${learningRec.chance}; at most ${LEARNING_POLICY.exploreCap.max} explore draw in ${LEARNING_POLICY.exploreCap.window} handovers${this.djSettings?.effective.learning ? '' : '; learning off'}; prior ${priors.hash}, ${priors.source.ratings} rated plans).`] : [];
      // EMF-S23: a used pin, or one that could not be used, is always said in plain words.
      const pinWhy = pinUsed ? [`Pinned by the owner (${TRANSITION_PINS_POLICY}): ${pinUsed.key}, pre-checked now (${precheck ? precheckLabel(precheck) : 'no report'}); listening NOT TESTED.`]
        : pin ? [`The pinned handover ${pin.key} could not be used (${failedChecks.find(f => f.recipe.startsWith('pinned '))?.reason ?? 'unknown'}); the ladder chose this one instead.`] : [];
      const chosenWithRung: typeof chosen = ladderWhy.length || learnWhy.length || pinWhy.length ? {...chosen, why: [...(chosen.why ?? []), ...pinWhy, ...ladderWhy, ...learnWhy]} : chosen;
      const record = setTransitionRecord(chosenWithRung, {id: fromSet.asset.id, sha256: fromSet.asset.file.sha256},
        {id: toAsset.id, sha256: toAsset.file.sha256, frames: toRecording.buffer.length}, rate, pinUsed ? 'manual' : explore ? 'explore' : options.recipe && options.recipe !== 'auto' ? 'manual' : 'auto', pinUsed ? null : explore?.seed ?? null, engineRec,
        this.djSettings ? ('allowListOverridden' in picked.plan && picked.plan.allowListOverridden ? {...this.djSettings.stamp, allowListOverridden: true} : this.djSettings.stamp) : undefined,
        learningRec);
      from.set = {...fromSet, bpm: plan.fromBpm, grid: chosen.fromGrid.source,
        motion: {at: effect.frame, sourceFrame: plan.fromExitFrame - plan.preRollFrames,
          ...('nativeRate' in plan && plan.nativeRate ? {rate: plan.nativeRate.outgoing} : {}),
          ...('outgoingStretch' in plan && plan.outgoingStretch ? {stretch: {tempoRatio: plan.outgoingStretch.tempoRatio, rampIn: plan.outgoingStretch.rampIn}} :
            loopBuffer ? {loopFrames: delayFor()} : {})}};
      this.voices.push({source: incoming, start: {at, entryCueId: 'mix-entry'},
        set: {asset: toAsset, deck, bpm: plan.toBpm, grid: chosen.toGrid.source, offset: prepared.entryFrame, mapping: prepared.mapping,
          ...(prepared.sourceStartFrame !== undefined ? {sourceStartFrame: prepared.sourceStartFrame} : {}),
          ...(prepared.nativeJoin ? {nativeJoin: prepared.nativeJoin} : {})}});
      this.plan = {at, end};
      const tempoRatio = 'tempoRatio' in plan ? plan.tempoRatio : 1;
      this.mix = {phase: 'scheduled', earliestEffect: effect, ...(precheck ? {precheck} : {}),
        ...(cutAfterFail ? {fallbackAfterFailedPrecheck: {failedChecks: failedChecks.length, last: failedChecks.at(-1)!.reason}} : {}),
        reason: `${pinUsed ? `Pinned handover (${TRANSITION_PINS_POLICY}). ` : pin ? 'Pinned handover unusable; the ladder chose. ' : ''}${engine ? `Pair search ${engine.rung}: ${engine.rung === 'L0' ? 'checked plan from the table' : 'best modelled candidate, checked now'}. ` : ''}${chosen.kind === 'route-free' ? chosen.plan.reason : `Analyzed ${plan.recipe} at bar ${chosen.exitBar + 1}.`} ${precheck ? (cutAfterFail
          ? `Fallback after ${failedChecks.length} failed pre-check${failedChecks.length > 1 ? 's' : ''} (last: ${failedChecks.at(-1)!.reason}); ${lastRungAfterFail ? 'the shortest layered entry itself' : 'the cut itself'}: ${precheckLabel(precheck)}`
          : precheckLabel(precheck)) + '. ' : ''}Listening is untested.`,
        summary: {recipe: plan.recipe, fromBpm: plan.fromBpm, toBpm: plan.toBpm, tempoRatio,
          pitchSemitones: 'pitchSemitones' in plan ? plan.pitchSemitones : 0,
          confidence: 'confidence' in plan ? plan.confidence : 0, processor: prepared.processor,
          fromExitFrame: plan.fromExitFrame, toEntryFrame: plan.toEntryFrame, processedEntryFrame: prepared.entryFrame,
          outputFrames: prepared.incoming.buffer.length,
          ...(prepared.nativeJoin ? {nativeJoin: {...prepared.nativeJoin, at: joinAt!}} : {}),
          ...('levelMatch' in plan && plan.levelMatch ? {levelMatch: plan.levelMatch} : {}),
          ...('entryDelayFrames' in plan && plan.entryDelayFrames ? {entryDelayFrames: plan.entryDelayFrames} : {}),
          ...('nativeRate' in plan && plan.nativeRate ? {nativeRate: plan.nativeRate} : {}),
          ...('loopExtension' in plan && plan.loopExtension ? {loopExtension: plan.loopExtension} : {}),
          returnToOriginalTempo: 'returnToOriginalTempo' in plan ? plan.returnToOriginalTempo : false,
          fromHash: fromSet.asset.file.sha256, toHash: toAsset.file.sha256,
          set: {fromId: fromSet.asset.id, toId: toAsset.id, exitBar: chosen.exitBar + 1, boundaryBar: chosen.boundaryBar + 1,
            boundaryBars: boundary.bars, anchor: boundary.anchor, fromGrid: chosen.fromGrid.source,
            toGrid: chosen.toGrid.source, tempoChange: plan.toBpm / plan.fromBpm, notes: [...chosen.notes],
            transition: record, why: [...(chosenWithRung.why ?? [])], ...(chosen.structure ? {structure: chosen.structure} : {}),
            ...('choreography' in plan && plan.choreography ? {choreography: plan.choreography.description} : {}),
            entry: {seconds: plan.toEntryFrame / rate, fraction: plan.toEntryFrame / toRecording.buffer.length,
              rank: 'entry' in plan ? plan.entry?.rank ?? null : null}}}};
      if (explore && this.explore && !pinUsed) this.explore = {...this.explore, next: (this.explore.next + 1) % 2 ** 31};
      if (learningRec) this.learning = {...this.learning, history: [...this.learning.history, learningRec.selection].slice(-32)};
      this.lastFamily = familyOf(recipeKey);
      this.decisions.add({at: new Date().toISOString(), fromId: fromSet.asset.id, toId: toAsset.id, kind: 'decision',
        text: `${RUNG_TEXT[rung]}: ${recipeKey} at bar ${chosen.exitBar + 1}.`, engine: engineRec});
      incoming = null; // ownership transferred to this.voices
      this.retainSetSongs([]);
    } catch (error) {
      incoming?.release(); incoming = null;
      if (current()) {
        if (this.mix?.phase !== 'unavailable') this.mix = {phase: 'unavailable', summary: null,
          reason: `${error instanceof Error ? error.message : String(error)} The playing song is unchanged.`};
        throw error;
      }
    } finally {
      // Release the prepared decode on success, abort, unavailable and failure alike; a newer
      // scheduleMixTo (which replaced mixAbort) owns the retained set from then on.
      const superseded = this.mixAbort !== controller && this.mixAbort !== null;
      if (this.mixAbort === controller) this.mixAbort = null;
      if (!superseded) this.retainSetSongs([]);
    }
  }

  private async prepareSetIncoming(choice: SetTransitionChoice, to: DecodedRecording,
    analysisA: MixAnalysis | null, analysisB: MixAnalysis | null, signal: AbortSignal): Promise<PreparedSet> {
    requireAudio(choice.kind !== 'unavailable', choice.kind === 'unavailable' ? choice.reason : '');
    if (choice.kind === 'analyzed' && ['tempo-ramp', 'brake'].includes(choice.plan.recipe)) {
      const ready = await renderPlannedMix(this.context, {buffer: {length: choice.plan.fromFrames}}, to, choice.plan,
        {from: analysisA!, to: analysisB!}, signal, this.mixRuntime);
      return {plan: ready.plan, incoming: ready.incoming, entryFrame: ready.entryFrame, mapping: null, processor: ready.processed.processor};
    }
    if (choice.kind === 'analyzed' && isBeatmatchedRecipe(choice.plan.recipe)) {
      const ready = await renderSetBlend(this.context, to, choice.plan, analysisB!, signal, this.mixRuntime);
      return {plan: ready.plan, incoming: ready.incoming, entryFrame: ready.entryFrame,
        mapping: ready.mapping, sourceStartFrame: ready.sourceStartFrame, nativeJoin: ready.nativeJoin,
        processor: ready.processor};
    }
    // Cut and route-free recipes play the verified native B buffer directly.
    return {plan: choice.plan, incoming: to, entryFrame: choice.plan.toEntryFrame, mapping: null, processor: 'native-pcm@1'};
  }

  /** Release voices of a completed set transition and return the new song to a direct connection. */
  private settleCompletedTransition(): void {
    if (!this.plan || this.voices.length < 2 || this.clock.currentFrame < this.plan.end.frame) return;
    if (this.hybrid || !this.voices.every(v => v.set)) return;
    const last = this.voices.at(-1)!;
    for (const voice of this.voices.slice(0, -1)) {
      voice.source.release();
      if (voice.set) { this.perfMoves.delete(voice.set.deck); this.perfLast.delete(voice.set.deck); this.perfLoops.delete(voice.set.deck); this.liveOffsets.delete(voice.set.deck); }
    }
    this.voices = [last];
    if (last.source instanceof RecordedSource) last.source.settleMixEntry();
    this.plan = null;
    this.mix = null;
  }

  private decodeSetSong(assetId: string): Promise<DecodedRecording> {
    const existing = this.setDecoded.get(assetId);
    if (existing) return existing;
    const asset = this.setSongs().find(a => a.id === assetId);
    if (!asset) return Promise.reject(new Error(`Unknown set song ${assetId}.`));
    const task = decodeRecording(this.loaded, this.context, asset).then(recording => {
      try { this.analyses.observe?.(recording); } catch { /* Display summaries never block audio. */ }
      return recording;
    }).catch(error => {
      if (this.setDecoded.get(assetId) === task) this.setDecoded.delete(assetId);
      throw error;
    });
    this.setDecoded.set(assetId, task);
    return task;
  }

  /** Keep only these decoded songs in the cache; playing voices own their own buffers. */
  private retainSetSongs(ids: readonly string[]): void {
    for (const id of [...this.setDecoded.keys()]) if (!ids.includes(id)) this.setDecoded.delete(id);
  }

  private requestedId(): string | null {
    const selected = this.selected;
    if (selected === null) return null;
    if (selected === 'a') return this.pair.from.id;
    if (selected === 'b') return this.pair.to.id;
    if ('assetId' in selected) return this.voices.at(-1)?.set?.asset.id ?? selected.assetId;
    return selected.recipe.id;
  }

  private get leadFrames(): number { return Math.ceil(0.1 * this.clock.sampleRate); }
  private cancelVoices(): void {
    ++this.transitionOperation;
    this.cancelPairSearch('playback changed');
    this.abortMixPreparation();
    for (const voice of this.voices) voice.source.release();
    this.voices = [];
    this.perfMoves.clear(); this.perfLast.clear(); this.perfLoops.clear(); this.liveOffsets.clear();
    // S22 increment 3b: nothing the rack scheduled for the old playback may sound later (FX off stays as it was).
    try { this.master?.clearEffects(); } catch { /* the rack isolates its own failures */ }
    this.fxMoves.length = 0;
    this.plan = null;
    this.hybrid = null;
    this.mix = null;
    this.clock.invalidate();
  }
  private setOutput(enabled: boolean): void {
    this.output.gain.setValueAtTime(enabled && !this.muted ? this.volume : 0, this.context.currentTime);
  }
  private abortMixPreparation(): void {
    this.mixAbort?.abort(); this.mixAbort = null;
    if (!this.plan) this.mix = null;
  }
  private onContextState(): void {
    if (this.state === 'closed') return;
    if (this.context.state === 'closed') {
      this.stop();
      this.state = 'closed';
      return;
    }
    if (!this.wantsRunning) {
      this.setOutput(false);
      if (this.context.state === 'running') void this.context.suspend().catch(() => undefined);
    } else if (this.state !== 'loading' && this.context.state !== 'running') {
      // OS/device interruption is a pause. Recovery requires a new user gesture.
      ++this.operation;
      this.abortMixPreparation();
      this.wantsRunning = false;
      this.state = 'paused';
      this.setOutput(false);
    }
  }
}
