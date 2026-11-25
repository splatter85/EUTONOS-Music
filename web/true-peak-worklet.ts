/**
 * EMF-S22 increment 3a: AudioWorkletProcessor around the pure limiter core.
 * Loaded with audioWorklet.addModule(new URL('./true-peak-worklet.js', import.meta.url)) by
 * web/fx-rack.ts (the same module-relative pattern as web/mix-precheck.ts). The core module sits
 * beside it in dist/web, which the existing static server already serves.
 *
 * The processor posts {type:'ready', latencyFrames} when constructed and {type:'error'} if the
 * core cannot be built or throws; the caller then disables the rack and keeps the dry path.
 */
import {TruePeakLimiter, type LimiterStats} from './true-peak-limiter.js';

export const TRUE_PEAK_PROCESSOR = 'eutonos-true-peak-limiter';

export type LimiterMessage =
  | {type: 'ready'; latencyFrames: number; sampleRate: number; channels: number}
  | {type: 'error'; reason: string}
  | {type: 'stats'; stats: LimiterStats};

interface ProcessorBase {
  readonly port: MessagePort;
}
type ProcessorConstructor = new (options?: AudioWorkletNodeOptions) => ProcessorBase;
export interface TruePeakProcessorInstance extends ProcessorBase {
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

/** Built from an injected base so Node tests can exercise the processor without a worklet scope. */
export function createTruePeakProcessor(Base: ProcessorConstructor, rate: number): new (options?: AudioWorkletNodeOptions) => TruePeakProcessorInstance {
  return class TruePeakProcessor extends Base {
    private limiter: TruePeakLimiter | null = null;
    private failed = false;
    constructor(options?: AudioWorkletNodeOptions) {
      super(options);
      const requested = (options?.processorOptions as {channels?: unknown} | undefined)?.channels;
      const channels = typeof requested === 'number' ? requested : 2;
      try {
        this.limiter = new TruePeakLimiter(rate, channels);
        this.post({type: 'ready', latencyFrames: this.limiter.latencyFrames, sampleRate: rate, channels});
      } catch (error) {
        this.fail(error);
      }
      this.port.onmessage = (event: MessageEvent) => {
        const data = event.data as {type?: unknown} | null;
        if (data?.type === 'stats' && this.limiter) this.post({type: 'stats', stats: this.limiter.stats()});
      };
    }
    private post(message: LimiterMessage): void {
      try { this.port.postMessage(message); } catch { /* a closed port must not break audio */ }
    }
    private fail(error: unknown): void {
      if (this.failed) return;
      this.failed = true; this.limiter = null;
      this.post({type: 'error', reason: error instanceof Error ? error.message : String(error)});
    }
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      const input = inputs[0] ?? [], output = outputs[0] ?? [];
      const frames = output[0]?.length ?? 0;
      if (this.limiter && !this.failed) {
        try { this.limiter.process(input, output, frames); return true; }
        catch (error) { this.fail(error); }
      }
      // Failed core: the dry signal passes unchanged (as before S22, no dropout); the owner
      // disables the rack and routes around this node on 'error'.
      output.forEach((channel, i) => { const source = input[i] ?? input[0]; if (source) channel.set(source); else channel.fill(0); });
      return true;
    }
  };
}

interface WorkletScope {
  AudioWorkletProcessor?: ProcessorConstructor;
  registerProcessor?: (name: string, processor: ProcessorConstructor) => void;
  sampleRate?: number;
}
const scope = globalThis as unknown as WorkletScope;
if (typeof scope.registerProcessor === 'function' && scope.AudioWorkletProcessor && typeof scope.sampleRate === 'number') {
  scope.registerProcessor(TRUE_PEAK_PROCESSOR, createTruePeakProcessor(scope.AudioWorkletProcessor, scope.sampleRate));
}
