/**
 * Durable, local-only store for blind A/B choices (EMF-S23, `em.ab-choice.v1`): one JSON line per choice in
 * `<root>/local/transition-ab/choices.jsonl` (the repo's git-ignored `/local/`). The phone relay is the only writer.
 * Append-only and deduplicated by record id. Same safety rules as the ratings file: directories are created one component
 * at a time and refused if any is a symlink or junction; the file is refused if it is not a plain file and is opened with
 * O_NOFOLLOW where the OS has it; a size cap applies; writes are serialized. Errors carry a code, never a path.
 */
import {constants} from 'node:fs';
import {lstat, mkdir, open} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AB_LIMITS, parseAbChoice, parseAbChoiceLines, type AbChoiceRecord} from '../web/ab-protocol.js';

export const AB_DIR_SEGMENTS = ['local', 'transition-ab'] as const;
export const AB_FILE_NAME = 'choices.jsonl';
export const AB_FILE_LIMITS = Object.freeze({maxFileBytes: 2 * 1024 * 1024, maxLineBytes: AB_LIMITS.maxLineBytes});
export const defaultAbRoot = fileURLToPath(new URL('../../', import.meta.url));

export type AbFileErrorCode = 'unsafe' | 'full' | 'line-too-large' | 'invalid';
export class AbChoiceFileError extends Error {
  constructor(readonly code: AbFileErrorCode, message: string) { super(message); }
}
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const enoent = (error: NodeJS.ErrnoException): null => { if (error.code === 'ENOENT') return null; throw error; };

export class AbChoiceFile {
  private queue: Promise<unknown> = Promise.resolve();
  readonly directory: string;
  readonly path: string;

  constructor(readonly root: string = defaultAbRoot) {
    this.directory = join(resolve(root), ...AB_DIR_SEGMENTS);
    this.path = join(this.directory, AB_FILE_NAME);
  }
  private async ensureDirectory(create: boolean): Promise<boolean> {
    let current = resolve(this.root);
    for (const segment of AB_DIR_SEGMENTS) {
      current = join(current, segment);
      let info = await lstat(current).catch(enoent);
      if (!info) {
        if (!create) return false;
        await mkdir(current).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
        info = await lstat(current);
      }
      if (info.isSymbolicLink() || !info.isDirectory()) throw new AbChoiceFileError('unsafe', `${segment} is not a plain directory.`);
    }
    return true;
  }
  private async readText(create: boolean): Promise<string> {
    if (!await this.ensureDirectory(create)) return '';
    const info = await lstat(this.path).catch(enoent);
    if (!info) return '';
    if (info.isSymbolicLink() || !info.isFile()) throw new AbChoiceFileError('unsafe', 'The A/B choice file is not a plain file.');
    if (info.size > AB_FILE_LIMITS.maxFileBytes) throw new AbChoiceFileError('full', 'The A/B choice file is full.');
    const handle = await open(this.path, constants.O_RDONLY | NO_FOLLOW);
    try {
      if (!(await handle.stat()).isFile()) throw new AbChoiceFileError('unsafe', 'The A/B choice file is not a plain file.');
      return await handle.readFile({encoding: 'utf8'});
    } finally { await handle.close(); }
  }
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Validates, then appends one line. A record whose id is already stored is not written twice. */
  append(value: unknown): Promise<{duplicate: boolean; lines: number; record: AbChoiceRecord}> {
    let record: AbChoiceRecord;
    try { record = parseAbChoice(value); } catch (error) {
      return Promise.reject(new AbChoiceFileError('invalid', error instanceof Error ? error.message.slice(0, 160) : 'Invalid A/B choice'));
    }
    const line = JSON.stringify(record) + '\n';
    if (Buffer.byteLength(line) > AB_FILE_LIMITS.maxLineBytes) return Promise.reject(new AbChoiceFileError('line-too-large', 'The A/B choice is too large.'));
    return this.serialize(async () => {
      const text = await this.readText(true);
      const existing = parseAbChoiceLines(text);
      if (existing.entries.some(e => e.id === record.id)) return {duplicate: true, lines: existing.lines, record};
      if (Buffer.byteLength(text) + Buffer.byteLength(line) > AB_FILE_LIMITS.maxFileBytes) throw new AbChoiceFileError('full', 'The A/B choice file is full.');
      const handle = await open(this.path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | NO_FOLLOW, 0o600);
      try {
        if (!(await handle.stat()).isFile()) throw new AbChoiceFileError('unsafe', 'The A/B choice file is not a plain file.');
        await handle.write(line);
      } finally { await handle.close(); }
      return {duplicate: false, lines: existing.lines + 1, record};
    });
  }

  /** Every readable record (one per id, first stored wins) plus counts; unreadable lines are skipped and counted. */
  read(): Promise<{entries: AbChoiceRecord[]; lines: number; skipped: number}> {
    return this.serialize(async () => {
      const parsed = parseAbChoiceLines(await this.readText(false));
      const seen = new Set<string>();
      const entries = parsed.entries.filter(e => !seen.has(e.id) && (seen.add(e.id), true));
      return {entries, lines: parsed.lines, skipped: parsed.skipped};
    });
  }
}
