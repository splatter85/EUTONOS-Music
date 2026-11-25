/**
 * Durable, local-only store for hot cues (S22 increment 2a): one JSON file, `<root>/local/hot-cues/cues.json`
 * (the repo's git-ignored `/local/`). The phone relay is the only writer. Same safety rules as the settings and
 * dossier files: directories are created one component at a time and refused if any is a symlink or junction; an
 * existing target that is not a plain file is refused; files open with O_NOFOLLOW where the OS has it; a write goes to
 * a temporary file in the same folder and is renamed over the target; a size cap applies. Errors carry a code and a
 * fixed message, never a path.
 *
 * A write is a per-song merge: a song replaces the stored one only when its `updatedAt` is strictly newer, so a stale
 * writer can never overwrite a newer record. A write that changes nothing is not saved and does not count in `rev`.
 */
import {constants} from 'node:fs';
import {lstat, mkdir, open, rename, unlink} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {HOT_CUES_ENVELOPE, HOT_CUE_LIMITS, isTooLargeMessage, mergeHotCueSongs, parseHotCuesDoc, parseHotCuesPatch, type HotCuesDoc} from '../web/hot-cues.js';

export const HOT_CUE_DIR_SEGMENTS = ['local', 'hot-cues'] as const;
export const HOT_CUE_FILE_NAME = 'cues.json';
export const HOT_CUE_FILE_LIMITS = Object.freeze({maxFileBytes: HOT_CUE_LIMITS.maxBytes + 1024});
export const defaultHotCueRoot = fileURLToPath(new URL('../../', import.meta.url));

export type HotCueFileErrorCode = 'unsafe' | 'too-large' | 'invalid';
export class HotCueFileError extends Error {
  constructor(readonly code: HotCueFileErrorCode, message: string) { super(message); }
}
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const enoent = (error: NodeJS.ErrnoException): null => { if (error.code === 'ENOENT') return null; throw error; };
const refusal = (error: unknown): HotCueFileError => {
  const message = error instanceof Error ? error.message.slice(0, 160) : 'Invalid hot cues';
  return new HotCueFileError(isTooLargeMessage(message) ? 'too-large' : 'invalid', message);
};

export const defaultHotCueDoc = (): HotCuesDoc => ({version: HOT_CUES_ENVELOPE, updatedAt: null, rev: 0, songs: {}});

export class HotCueFile {
  private queue: Promise<unknown> = Promise.resolve();
  readonly directory: string;

  constructor(readonly root: string = defaultHotCueRoot) {
    this.directory = join(resolve(root), ...HOT_CUE_DIR_SEGMENTS);
  }
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }
  private async ensureDirectory(create: boolean): Promise<boolean> {
    let current = resolve(this.root);
    for (const segment of HOT_CUE_DIR_SEGMENTS) {
      current = join(current, segment);
      let info = await lstat(current).catch(enoent);
      if (!info) {
        if (!create) return false;
        await mkdir(current).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
        info = await lstat(current);
      }
      if (info.isSymbolicLink() || !info.isDirectory()) throw new HotCueFileError('unsafe', `${segment} is not a plain directory.`);
    }
    return true;
  }
  private get target(): string { return join(this.directory, HOT_CUE_FILE_NAME); }

  private async readStored(): Promise<HotCuesDoc | null> {
    if (!await this.ensureDirectory(false)) return null;
    const info = await lstat(this.target).catch(enoent);
    if (!info) return null;
    if (info.isSymbolicLink() || !info.isFile()) throw new HotCueFileError('unsafe', 'The hot cue file is not a plain file.');
    if (info.size > HOT_CUE_FILE_LIMITS.maxFileBytes) throw new HotCueFileError('too-large', 'The stored hot cue file is too large.');
    const handle = await open(this.target, constants.O_RDONLY | NO_FOLLOW);
    try {
      if (!(await handle.stat()).isFile()) throw new HotCueFileError('unsafe', 'The hot cue file is not a plain file.');
      const text = await handle.readFile({encoding: 'utf8'});
      try { return parseHotCuesDoc(JSON.parse(text)); } catch { throw new HotCueFileError('invalid', 'The stored hot cues are not valid.'); }
    } finally { await handle.close(); }
  }

  /** The stored cues, or an empty doc when nothing was saved. */
  read(): Promise<HotCuesDoc> {
    return this.serialize(async () => (await this.readStored()) ?? defaultHotCueDoc());
  }

  /** Merges `patch` (`{songs}`) per song, newest `updatedAt` wins, and writes atomically. Returns the doc now stored. */
  write(patch: unknown, now: Date = new Date()): Promise<HotCuesDoc> {
    let incoming;
    try { incoming = parseHotCuesPatch(patch); } catch (error) { return Promise.reject(refusal(error)); }
    return this.serialize(async () => {
      await this.ensureDirectory(true);
      let current: HotCuesDoc | null = null;
      try { current = await this.readStored(); } catch (error) {
        // A damaged or oversized file is replaced by a valid write; an unsafe one is never touched.
        if (!(error instanceof HotCueFileError) || error.code === 'unsafe') throw error;
      }
      let merged;
      try { merged = mergeHotCueSongs(current?.songs ?? {}, incoming); } catch (error) { throw refusal(error); }
      if (merged.taken.length === 0) return current ?? defaultHotCueDoc();
      const doc: HotCuesDoc = {version: HOT_CUES_ENVELOPE, updatedAt: now.toISOString(), rev: Math.min(HOT_CUE_LIMITS.maxRev, (current?.rev ?? 0) + 1), songs: merged.songs};
      const body = Buffer.from(JSON.stringify(doc) + '\n');
      if (body.byteLength > HOT_CUE_FILE_LIMITS.maxFileBytes) throw new HotCueFileError('too-large', 'The hot cues are too large.');
      const existing = await lstat(this.target).catch(enoent);
      if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new HotCueFileError('unsafe', 'The hot cue file is not a plain file.');
      const temporary = join(this.directory, `tmp-${randomBytes(8).toString('hex')}.part`);
      try {
        const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600);
        try { await handle.writeFile(body); await handle.sync().catch(() => undefined); } finally { await handle.close(); }
        await rename(temporary, this.target);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      return doc;
    });
  }
}
