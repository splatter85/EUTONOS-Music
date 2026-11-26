/**
 * EMF-S24: the audio a teaser cue plays, rendered ahead as one finite passage for `RecordedSource.scheduleLoop` (pure; no
 * DOM, no Web Audio, Node-testable). Nothing here schedules audio.
 *
 * The passage starts with the playing song's own native samples from `startNative` for `spliceFrames` frames, so the
 * scheduled engage splice fades between identical signals (as a slip loop does). It then crossfades (equal-power, baked,
 * `fadeFrames`) into the incoming song from `incomingStart` at `gain`, sample-aligned so the incoming song's frame
 * `incomingStart + k` sits at passage frame `k` (its bar line on the playing song's bar line). The player's exit splice
 * (equal-power) then returns to the playing song at the shadow position, where it would have been had it never been teased.
 * No step is a hard cut.
 */
export interface TeaserPassageSpec {
  /** Native frame of the playing song at the engage frame. */
  readonly startNative: number;
  /** Native frame of the incoming song placed at passage frame 0 (a downbeat). */
  readonly incomingStart: number;
  /** Passage length in frames (covers the engage, the teaser and the exit splice). */
  readonly frames: number;
  /** The player's engage splice: the passage plays the song's own samples for this long. */
  readonly spliceFrames: number;
  /** Baked equal-power crossfade into the incoming song after the engage splice. */
  readonly fadeFrames: number;
  /** Linear gain on the incoming song (at most 1: never boosted). */
  readonly gain: number;
}

/** Why a passage cannot be rendered, or null. */
export function teaserPassageProblem(spec: TeaserPassageSpec, playingFrames: number, incomingFrames: number): string | null {
  const {startNative, incomingStart, frames, spliceFrames, fadeFrames, gain} = spec;
  for (const n of [startNative, incomingStart, frames, spliceFrames, fadeFrames]) if (!Number.isSafeInteger(n) || n < 0) return 'A teaser needs whole frames.';
  if (spliceFrames <= 0 || fadeFrames <= 0) return 'A teaser needs a splice and a crossfade.';
  if (!(Number.isFinite(gain) && gain > 0 && gain <= 1)) return 'A teaser gain must be above 0 and at most 1 (never boosted).';
  if (frames <= spliceFrames + fadeFrames) return 'The teaser is too short for its crossfade.';
  if (startNative + spliceFrames + fadeFrames > playingFrames) return 'The teaser would start past the end of the playing song.';
  if (incomingStart + frames > incomingFrames) return 'The teaser would run past the end of the incoming song.';
  return null;
}

/** Renders the passage with the playing song's channel count (an incoming mono song feeds every channel). */
export function renderTeaserPassage(playing: readonly Float32Array[], incoming: readonly Float32Array[], spec: TeaserPassageSpec): Float32Array[] {
  const problem = teaserPassageProblem(spec, playing[0]?.length ?? 0, incoming[0]?.length ?? 0);
  if (problem) throw new Error(problem);
  if (!incoming.length) throw new Error('The incoming song has no channels.');
  const {startNative: s, incomingStart: b, frames, spliceFrames: x, fadeFrames: f, gain} = spec;
  return playing.map((src, channel) => {
    const other = incoming[channel % incoming.length]!, out = new Float32Array(frames);
    for (let k = 0; k < frames; k++) {
      if (k < x) out[k] = src[s + k]!;
      else if (k < x + f) {
        const u = ((k - x) / f) * Math.PI / 2;
        out[k] = Math.cos(u) * src[s + k]! + Math.sin(u) * gain * other[b + k]!;
      } else out[k] = gain * other[b + k]!;
    }
    return out;
  });
}

/** Root-mean-square level of `frames` frames from `start` across all channels (0 for an empty span). */
export function spanRms(channels: readonly Float32Array[], start: number, frames: number): number {
  let sum = 0, count = 0;
  for (const data of channels) {
    const end = Math.min(data.length, start + frames);
    for (let i = Math.max(0, start); i < end; i++) { sum += data[i]! * data[i]!; count++; }
  }
  return count ? Math.sqrt(sum / count) : 0;
}
