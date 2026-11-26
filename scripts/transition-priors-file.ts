/**
 * Durable, local-only store for the transition prior snapshot (`em.transition-prior.v1`, engine increment 6):
 * `<root>/local/transition-priors/priors.json` (the repo's git-ignored `/local/`). It is a derived file: it is rebuilt
 * deterministically from the ratings file (`local/transition-ratings/ratings.jsonl`), so deleting it returns the engine to
 * its defaults until the next rebuild. Same safety rules as the settings, dossier and ratings files: directories are created
 * one component at a time and refused if any is a symlink or junction; an existing target that is not a plain file is
 * refused; files are opened with O_NOFOLLOW where the OS has it; a write goes to a temporary file in the same folder and is
 * renamed over the target; a size cap applies; writes are serialized. Errors carry a code and a fixed message, never a path.
 */
import {constants} from 'node:fs';
import {lstat, mkdir, open, rename, unlink} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildPriorSnapshot, LEARNING_POLICY, parsePriorSnapshot, serializePriorSnapshot, type AbChoiceLike, type PriorSnapshot} from '../web/engine-learning.js';
import type {TransitionFeedback} from '../web/transition-feedback.js';

export const PRIORS_DIR_SEGMENTS = ['local', 'transition-priors'] as const;
export const PRIORS_FILE_NAME = 'priors.json';
export const defaultPriorsRoot = fileURLToPath(new URL('../../', import.meta.url));

export type PriorsFileErrorCode = 'unsafe' | 'too-large' | 'invalid';
export class TransitionPriorsFileError extends Error {
  constructor(readonly code: PriorsFileErrorCode, message: string) { super(message); }
}
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const enoent = (error: NodeJS.ErrnoException): null => { if (error.code === 'ENOENT') return null; throw error; };

export class TransitionPriorsFile {
  private queue: Promise<unknown> = Promise.resolve();
  readonly directory: string;

  constructor(readonly root: string = defaultPriorsRoot) {
    this.directory = join(resolve(root), ...PRIORS_DIR_SEGMENTS);
  }
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }
  private async ensureDirectory(create: boolean): Promise<boolean> {
    let current = resolve(this.root);
    for (const segment of PRIORS_DIR_SEGMENTS) {
      current = join(current, segment);
      let info = await lstat(current).catch(enoent);
      if (!info) {
        if (!create) return false;
        await mkdir(current).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
        info = await lstat(current);
      }
      if (info.isSymbolicLink() || !info.isDirectory()) throw new TransitionPriorsFileError('unsafe', `${segment} is not a plain directory.`);
    }
    return true;
  }
  get target(): string { return join(this.directory, PRIORS_FILE_NAME); }

  private async readStored(): Promise<PriorSnapshot | null> {
    if (!await this.ensureDirectory(false)) return null;
    const info = await lstat(this.target).catch(enoent);
    if (!info) return null;
    if (info.isSymbolicLink() || !info.isFile()) throw new TransitionPriorsFileError('unsafe', 'The prior snapshot is not a plain file.');
    if (info.size > LEARNING_POLICY.maxSnapshotBytes) throw new TransitionPriorsFileError('too-large', 'The stored prior snapshot is too large.');
    const handle = await open(this.target, constants.O_RDONLY | NO_FOLLOW);
    try {
      if (!(await handle.stat()).isFile()) throw new TransitionPriorsFileError('unsafe', 'The prior snapshot is not a plain file.');
      const text = await handle.readFile({encoding: 'utf8'});
      try { return parsePriorSnapshot(JSON.parse(text)); } catch { throw new TransitionPriorsFileError('invalid', 'The stored prior snapshot is not valid.'); }
    } finally { await handle.close(); }
  }

  /** The stored snapshot, or null when there is none (the engine then uses its defaults). */
  read(): Promise<PriorSnapshot | null> { return this.serialize(() => this.readStored()); }

  /** Writes exactly `serializePriorSnapshot(snapshot)` atomically. */
  write(snapshot: PriorSnapshot): Promise<{bytes: number}> {
    let body: Buffer;
    try { body = Buffer.from(serializePriorSnapshot(parsePriorSnapshot(JSON.parse(serializePriorSnapshot(snapshot))))); }
    catch { return Promise.reject(new TransitionPriorsFileError('invalid', 'The prior snapshot is not valid.')); }
    if (body.byteLength > LEARNING_POLICY.maxSnapshotBytes) return Promise.reject(new TransitionPriorsFileError('too-large', 'The prior snapshot is too large.'));
    return this.serialize(async () => {
      await this.ensureDirectory(true);
      const existing = await lstat(this.target).catch(enoent);
      if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new TransitionPriorsFileError('unsafe', 'The prior snapshot is not a plain file.');
      const temporary = join(this.directory, `tmp-${randomBytes(8).toString('hex')}.part`);
      try {
        const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600);
        try { await handle.writeFile(body); await handle.sync().catch(() => undefined); } finally { await handle.close(); }
        await rename(temporary, this.target);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      return {bytes: body.byteLength};
    });
  }

  /** Rebuilds the snapshot from ratings (deterministic) and writes it. */
  /** EMF-S23: `abChoices` (blind A/B records) are optional; none gives exactly the ratings-only snapshot. */
  async rebuild(ratings: readonly TransitionFeedback[], abChoices: readonly AbChoiceLike[] = []): Promise<{snapshot: PriorSnapshot; bytes: number}> {
    const snapshot = buildPriorSnapshot(abChoices.length ? {ratings, abChoices} : {ratings});
    const {bytes} = await this.write(snapshot);
    return {snapshot, bytes};
  }

  /** Deletes the snapshot (the engine returns to its defaults). A missing file is not an error; a non-file is refused. */
  remove(): Promise<boolean> {
    return this.serialize(async () => {
      if (!await this.ensureDirectory(false)) return false;
      const info = await lstat(this.target).catch(enoent);
      if (!info) return false;
      if (info.isSymbolicLink() || !info.isFile()) throw new TransitionPriorsFileError('unsafe', 'The prior snapshot is not a plain file.');
      await unlink(this.target);
      return true;
    });
  }
}
