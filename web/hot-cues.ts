/**
 * Hot cue data (S22 increment 2a): strict schema `em.hot-cues.v1`, validators and the per-song merge.
 * Pure data (no DOM, no Node APIs, no audio): the PC file, the relay, the browser store and tests share it.
 *
 * Cues are keyed by the song's audio SHA-256 only. The key has no analysis version, so a cue survives any change of
 * the analysis (a new analysis version re-derives the grid, never the cue frames). A cue frame is an integer count of
 * frames at the audio FILE's own sample rate. Each song record carries its own `updatedAt`; when two copies of a song
 * differ, the one with the newest `updatedAt` replaces the other whole (a tie keeps the existing copy), so an older
 * pending edit can never overwrite a newer record. Deleting a cue writes a newer song record without it.
 * Unknown keys are refused everywhere. Nothing here plays or schedules audio.
 */
export const HOT_CUES_ENVELOPE = 'em.hot-cues.v1';
export const HOT_CUE_LIMITS = Object.freeze({
  slotsPerSong: 8,
  songs: 512,
  /** The PC file and the browser cache never exceed this many serialized bytes of songs. */
  maxBytes: 256 * 1024,
  /** Largest cue frame (an unsigned 32-bit count: more than 6 hours at 192 kHz). */
  maxFrame: 4_294_967_295,
  /** Grid nudge limit: 50 ms at the highest rate the app accepts (192 kHz). Use {@link gridOffsetLimitFrames} for a file's own rate. */
  maxGridOffsetFrames: 9600,
  maxRev: 1_000_000_000,
});
export const CUE_SNAPS = ['beat', 'bar', 'none'] as const;
export const CUE_GRID_SOURCES = ['measured', 'requested'] as const;
export type CueSnap = typeof CUE_SNAPS[number];
export type CueGridSource = typeof CUE_GRID_SOURCES[number];

export interface CueSlot {
  readonly slot: number;
  readonly frame: number;
  readonly snap: CueSnap;
  readonly gridSource: CueGridSource;
  readonly updatedAt: string;
}
export interface SongCues {
  /** Sorted by slot, each slot 0-7 at most once. */
  readonly slots: readonly CueSlot[];
  /** Grid nudge for this song in file-sample-rate frames, within +-50 ms. */
  readonly gridOffsetFrames: number;
  readonly updatedAt: string;
}
export type HotCueSongs = Readonly<Record<string, SongCues>>;
/** What the PC file holds and the relay returns. */
export interface HotCuesDoc {
  readonly version: typeof HOT_CUES_ENVELOPE;
  /** ISO time of the last accepted write; `null` when nothing was ever saved. */
  readonly updatedAt: string | null;
  readonly rev: number;
  readonly songs: HotCueSongs;
}

const SHA256 = /^[0-9a-f]{64}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function exact(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`${label} has an unknown field`);
  for (const key of keys) if (!Object.hasOwn(value, key)) throw new Error(`${label}.${key} is missing`);
  return value;
}
const isoTime = (v: unknown, label: string): string => {
  if (typeof v !== 'string' || !ISO_TIME.test(v) || Number.isNaN(Date.parse(v))) throw new Error(`${label} must be an ISO time`);
  return v;
};
const intIn = (v: unknown, lo: number, hi: number, label: string): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < lo || v > hi) throw new Error(`${label} must be an integer from ${lo} to ${hi}`);
  return v;
};

export const isAudioSha256 = (value: unknown): value is string => typeof value === 'string' && SHA256.test(value);
/** 50 ms in frames at a file's sample rate (never more than the schema bound). */
export const gridOffsetLimitFrames = (sampleRate: number): number =>
  Math.min(HOT_CUE_LIMITS.maxGridOffsetFrames, Math.round(0.05 * sampleRate));
export const emptySongCues = (updatedAt: string): SongCues => ({slots: [], gridOffsetFrames: 0, updatedAt});
export const timeOf = (iso: string | null | undefined): number => iso === null || iso === undefined ? -Infinity : Date.parse(iso);

export function parseCueSlot(value: unknown, label = 'slot'): CueSlot {
  const o = exact(value, ['slot', 'frame', 'snap', 'gridSource', 'updatedAt'], label);
  if (!(CUE_SNAPS as readonly unknown[]).includes(o.snap)) throw new Error(`${label}.snap is not allowed`);
  if (!(CUE_GRID_SOURCES as readonly unknown[]).includes(o.gridSource)) throw new Error(`${label}.gridSource is not allowed`);
  return {slot: intIn(o.slot, 0, HOT_CUE_LIMITS.slotsPerSong - 1, `${label}.slot`), frame: intIn(o.frame, 0, HOT_CUE_LIMITS.maxFrame, `${label}.frame`),
    snap: o.snap as CueSnap, gridSource: o.gridSource as CueGridSource, updatedAt: isoTime(o.updatedAt, `${label}.updatedAt`)};
}
export function parseSongCues(value: unknown, label = 'song'): SongCues {
  const o = exact(value, ['slots', 'gridOffsetFrames', 'updatedAt'], label);
  if (!Array.isArray(o.slots) || o.slots.length > HOT_CUE_LIMITS.slotsPerSong) throw new Error(`${label}.slots must be a list of at most ${HOT_CUE_LIMITS.slotsPerSong}`);
  const slots = o.slots.map((s, i) => parseCueSlot(s, `${label}.slots[${i}]`)).sort((a, b) => a.slot - b.slot);
  for (let i = 1; i < slots.length; i++) if (slots[i]!.slot === slots[i - 1]!.slot) throw new Error(`${label}.slots repeats a slot`);
  const max = HOT_CUE_LIMITS.maxGridOffsetFrames;
  return {slots, gridOffsetFrames: intIn(o.gridOffsetFrames, -max, max, `${label}.gridOffsetFrames`), updatedAt: isoTime(o.updatedAt, `${label}.updatedAt`)};
}
export function parseHotCueSongs(value: unknown): HotCueSongs {
  if (!isRecord(value)) throw new Error('songs must be an object');
  const keys = Object.keys(value);
  if (keys.length > HOT_CUE_LIMITS.songs) throw new Error(`at most ${HOT_CUE_LIMITS.songs} songs`);
  const out: Record<string, SongCues> = {};
  for (const key of keys) {
    if (!SHA256.test(key)) throw new Error('song keys must be the audio SHA-256 (64 lowercase hex)');
    out[key] = parseSongCues(value[key], 'song');
  }
  return out;
}
const sizeOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;
function checkSize(songs: HotCueSongs): void {
  if (sizeOf(songs) > HOT_CUE_LIMITS.maxBytes) throw new Error('hot cues are too large');
}
/** Strict check of a stored or returned doc. */
export function parseHotCuesDoc(value: unknown): HotCuesDoc {
  const o = exact(value, ['version', 'updatedAt', 'rev', 'songs'], 'hot cues');
  if (o.version !== HOT_CUES_ENVELOPE) throw new Error('hot cues envelope');
  const updatedAt = o.updatedAt === null ? null : isoTime(o.updatedAt, 'updatedAt');
  const songs = parseHotCueSongs(o.songs);
  checkSize(songs);
  return {version: HOT_CUES_ENVELOPE, updatedAt, rev: intIn(o.rev, 0, HOT_CUE_LIMITS.maxRev, 'rev'), songs};
}
/** A write body: `{songs}` (optionally with the version); refuses every other key. */
export function parseHotCuesPatch(value: unknown): HotCueSongs {
  if (!isRecord(value)) throw new Error('hot cues write must be an object');
  for (const key of Object.keys(value)) if (key !== 'version' && key !== 'songs') throw new Error('hot cues write has an unknown field');
  if (Object.hasOwn(value, 'version') && value.version !== HOT_CUES_ENVELOPE) throw new Error('hot cues envelope');
  const songs = parseHotCueSongs(value.songs);
  checkSize(songs);
  return songs;
}
export const isTooLargeMessage = (message: string): boolean => /too large/.test(message);

/**
 * Per-song merge: each song in `incoming` replaces the one in `base` only when its `updatedAt` is strictly newer
 * (or the song is new). Returns the merged songs plus the keys taken from `incoming`. Throws when the song or size
 * cap would be exceeded.
 */
export function mergeHotCueSongs(base: HotCueSongs, incoming: HotCueSongs): {songs: HotCueSongs; taken: string[]} {
  const songs: Record<string, SongCues> = {...base};
  const taken: string[] = [];
  for (const [sha, song] of Object.entries(incoming)) {
    const have = Object.hasOwn(songs, sha) ? songs[sha] : undefined;
    if (have && timeOf(song.updatedAt) <= timeOf(have.updatedAt)) continue;
    songs[sha] = song; taken.push(sha);
  }
  if (Object.keys(songs).length > HOT_CUE_LIMITS.songs) throw new Error(`at most ${HOT_CUE_LIMITS.songs} songs (too large)`);
  checkSize(songs);
  return {songs, taken};
}

export interface CueEdit {
  readonly frame: number;
  readonly snap: CueSnap;
  readonly gridSource: CueGridSource;
}
/** A strictly later time than `previous` (so two edits in one millisecond still order). */
export function nextStamp(now: Date, previous: string | null | undefined): string {
  const t = Math.max(now.getTime(), previous ? Date.parse(previous) + 1 : -Infinity);
  return new Date(t).toISOString();
}
/** Returns a new song record with `slot` set (validated), stamped `now`. */
export function withCueSlot(song: SongCues | undefined, slot: number, edit: CueEdit, now: Date): SongCues {
  const at = nextStamp(now, song?.updatedAt);
  const next = parseCueSlot({slot, frame: edit.frame, snap: edit.snap, gridSource: edit.gridSource, updatedAt: at});
  const slots = [...(song?.slots ?? []).filter(s => s.slot !== slot), next].sort((a, b) => a.slot - b.slot);
  return {slots, gridOffsetFrames: song?.gridOffsetFrames ?? 0, updatedAt: at};
}
export function withoutCueSlot(song: SongCues | undefined, slot: number, now: Date): SongCues {
  intIn(slot, 0, HOT_CUE_LIMITS.slotsPerSong - 1, 'slot');
  return {slots: (song?.slots ?? []).filter(s => s.slot !== slot), gridOffsetFrames: song?.gridOffsetFrames ?? 0, updatedAt: nextStamp(now, song?.updatedAt)};
}
export function withGridOffset(song: SongCues | undefined, frames: number, now: Date): SongCues {
  const max = HOT_CUE_LIMITS.maxGridOffsetFrames;
  intIn(frames, -max, max, 'gridOffsetFrames');
  return {slots: song?.slots ?? [], gridOffsetFrames: frames, updatedAt: nextStamp(now, song?.updatedAt)};
}
