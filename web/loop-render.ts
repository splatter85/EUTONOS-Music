/**
 * S22 increment 2b: the audio a slip loop or beat roll plays, rendered ahead as one finite "passage" (pure; no DOM,
 * no Web Audio, Node-testable). Nothing here schedules audio.
 *
 * Repetition j starts at passage frame round(j * period), so a fractional period never drifts: every repetition
 * starts within half a frame of its grid line. Inside a repetition the passage is the native recording from the loop
 * start, sample for sample. The last `seamFrames` of each repetition are a baked equal-power crossfade from the
 * recording running on past the loop end into the recording just before the loop start, so the next repetition
 * begins at full level exactly on its line and the wrap is never a hard cut. Repetition 0 begins with untouched native
 * samples, so the engage can fade between two identical signals.
 */
export const LOOP_SEAM_SECONDS = 0.005;

export interface LoopPassageSpec {
  /** Native frame where every repetition starts (output-rate frames). */
  readonly startNative: number;
  /** Repetition length in frames (may be fractional). */
  readonly periodFrames: number;
  /** Passage length in frames. */
  readonly frames: number;
  /** Baked crossfade at the end of every repetition. */
  readonly seamFrames: number;
}

/** Passage frame where repetition `j` starts. */
export const loopRepStart = (j: number, periodFrames: number): number => Math.round(j * periodFrames);

/** Why a passage cannot be rendered from a recording of `nativeFrames` frames, or null. */
export function loopPassageProblem(spec: LoopPassageSpec, nativeFrames: number): string | null {
  const {startNative, periodFrames, frames, seamFrames} = spec;
  if (!Number.isSafeInteger(startNative) || !Number.isSafeInteger(frames) || !Number.isSafeInteger(seamFrames) || frames <= 0 || seamFrames <= 0) return 'A loop needs whole frames.';
  if (!(periodFrames > 2 * seamFrames)) return 'The loop is too short for its seam.';
  if (startNative < seamFrames) return 'A loop cannot start this close to the beginning of the song.';
  if (startNative + Math.ceil(periodFrames) > nativeFrames) return 'The loop would run past the end of the song.';
  return null;
}

/** Renders the passage from the native channels (each channel independently, same gains). */
export function renderLoopPassage(channels: readonly Float32Array[], spec: LoopPassageSpec): Float32Array[] {
  const problem = loopPassageProblem(spec, channels[0]?.length ?? 0);
  if (problem) throw new Error(problem);
  const {startNative: s, periodFrames, frames, seamFrames: x} = spec;
  const fadeOut = new Float64Array(x), fadeIn = new Float64Array(x);
  for (let k = 0; k < x; k++) { const u = (k / x) * Math.PI / 2; fadeOut[k] = Math.cos(u); fadeIn[k] = Math.sin(u); }
  return channels.map(src => {
    const out = new Float32Array(frames);
    for (let j = 0; ; j++) {
      const r0 = loopRepStart(j, periodFrames);
      if (r0 >= frames) break;
      const length = loopRepStart(j + 1, periodFrames) - r0, plain = length - x;
      for (let k = 0; k < length && r0 + k < frames; k++) {
        if (k < plain) out[r0 + k] = src[s + k]!;
        else { const q = k - plain; out[r0 + k] = fadeOut[q]! * src[s + k]! + fadeIn[q]! * src[s - x + q]!; }
      }
    }
    return out;
  });
}

/** Native frame audible at passage frame `offset` (the seam reports the repetition it fades out of). */
export function loopAudibleNative(offset: number, spec: Pick<LoopPassageSpec, 'startNative' | 'periodFrames'>): number {
  let j = Math.max(0, Math.floor(offset / spec.periodFrames));
  while (j > 0 && loopRepStart(j, spec.periodFrames) > offset) j--;
  while (loopRepStart(j + 1, spec.periodFrames) <= offset) j++;
  return spec.startNative + offset - loopRepStart(j, spec.periodFrames);
}
