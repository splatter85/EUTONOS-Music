/**
 * Durable, local-only store for pinned handovers (EMF-S23 transition editor): one JSON file,
 * `<root>/local/transition-pins/pins.json` (the repo's git-ignored `/local/`). The phone relay is the only writer. Same
 * safety rules as the settings, hot cue and dossier files: directories are created one component at a time and refused if
 * any is a symlink or junction; an existing target that is not a plain file is refused; files open with O_NOFOLLOW where
 * the OS has it; a write goes to a temporary file in the same folder and is renamed over the target; a size cap applies;
 * writes are serialized. Errors carry a code and a fixed message, never a path.
 *
 * A write is a per-pair merge: a pin replaces the stored one only when its `updatedAt` is strictly newer, so a stale writer
 * can never overwrite a newer record. A write that changes nothing is not saved and does not count in `rev`.
 */
import {constants} from 'node:fs';
import {lstat, mkdir, open, rename, unlink} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {emptyTransitionPinsDoc, isTooLargeMessage, mergeTransitionPins, parseTransitionPinsDoc, parseTransitionPinsPatch, PIN_LIMITS,
  TRANSITION_PINS_ENVELOPE, type TransitionPinsDoc} from '../web/transition-pins.js';

export const PIN_DIR_SEGMENTS = ['local', 'transition-pins'] as const;
export const PIN_FILE_NAME = 'pins.json';
export const PIN_FILE_LIMITS = Object.freeze({maxFileBytes: PIN_LIMITS.maxBytes + 1024});
export const defaultPinRoot = fileURLToPath(new URL('../../', import.meta.url));

export type PinFileErrorCode = 'unsafe' | 'too-large' | 'invalid';
export class TransitionPinFileError extends Error {
  constructor(readonly code: PinFileErrorCode, message: string) { super(message); }
}
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const enoent = (error: NodeJS.ErrnoException): null => { if (error.code === 'ENOENT') return null; throw error; };
const refusal = (error: unknown): TransitionPinFileError => {
  const message = error instanceof Error ? error.message.slice(0, 160) : 'Invalid transition pins';
  return new TransitionPinFileError(isTooLargeMessage(message) ? 'too-large' : 'invalid', message);
};

export class TransitionPinFile {
  private queue: Promise<unknown> = Promise.resolve();
  readonly directory: string;

  constructor(readonly root: string = defaultPinRoot) {
    this.directory = join(resolve(root), ...PIN_DIR_SEGMENTS);
  }
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }
  private async ensureDirectory(create: boolean): Promise<boolean> {
    let current = resolve(this.root);
    for (const segment of PIN_DIR_SEGMENTS) {
      current = join(current, segment);
      let info = await lstat(current).catch(enoent);
      if (!info) {
        if (!create) return false;
        await mkdir(current).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
        info = await lstat(current);
      }
      if (info.isSymbolicLink() || !info.isDirectory()) throw new TransitionPinFileError('unsafe', `${segment} is not a plain directory.`);
    }
    return true;
  }
  get target(): string { return join(this.directory, PIN_FILE_NAME); }

  private async readStored(): Promise<TransitionPinsDoc | null> {
    if (!await this.ensureDirectory(false)) return null;
    const info = await lstat(this.target).catch(enoent);
    if (!info) return null;
    if (info.isSymbolicLink() || !info.isFile()) throw new TransitionPinFileError('unsafe', 'The transition pin file is not a plain file.');
    if (info.size > PIN_FILE_LIMITS.maxFileBytes) throw new TransitionPinFileError('too-large', 'The stored transition pin file is too large.');
    const handle = await open(this.target, constants.O_RDONLY | NO_FOLLOW);
    try {
      if (!(await handle.stat()).isFile()) throw new TransitionPinFileError('unsafe', 'The transition pin file is not a plain file.');
      const text = await handle.readFile({encoding: 'utf8'});
      try { return parseTransitionPinsDoc(JSON.parse(text)); } catch { throw new TransitionPinFileError('invalid', 'The stored transition pins are not valid.'); }
    } finally { await handle.close(); }
  }

  /** The stored pins, or an empty doc when nothing was saved. */
  read(): Promise<TransitionPinsDoc> {
    return this.serialize(async () => (await this.readStored()) ?? emptyTransitionPinsDoc());
  }

  /** Merges `patch` (`{pins}`) per pair, newest `updatedAt` wins, and writes atomically. Returns the doc now stored. */
  write(patch: unknown, now: Date = new Date()): Promise<TransitionPinsDoc> {
    let incoming;
    try { incoming = parseTransitionPinsPatch(patch); } catch (error) { return Promise.reject(refusal(error)); }
    return this.serialize(async () => {
      await this.ensureDirectory(true);
      let current: TransitionPinsDoc | null = null;
      try { current = await this.readStored(); } catch (error) {
        // A damaged or oversized file is replaced by a valid write; an unsafe one is never touched.
        if (!(error instanceof TransitionPinFileError) || error.code === 'unsafe') throw error;
      }
      let merged;
      try { merged = mergeTransitionPins(current?.pins ?? {}, incoming); } catch (error) { throw refusal(error); }
      if (merged.taken.length === 0) return current ?? emptyTransitionPinsDoc();
      const doc: TransitionPinsDoc = {version: TRANSITION_PINS_ENVELOPE, updatedAt: now.toISOString(),
        rev: Math.min(PIN_LIMITS.maxRev, (current?.rev ?? 0) + 1), pins: merged.pins};
      const body = Buffer.from(JSON.stringify(doc) + '\n');
      if (body.byteLength > PIN_FILE_LIMITS.maxFileBytes) throw new TransitionPinFileError('too-large', 'The transition pins are too large.');
      const existing = await lstat(this.target).catch(enoent);
      if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new TransitionPinFileError('unsafe', 'The transition pin file is not a plain file.');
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
