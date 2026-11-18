/** Node journal input. Feedback rows preserve the recorded verdict; bare plans carry no baseline.
 * A handover row can also carry the original evaluator measurements and captured fixed A gain.
 * Only explicit final handover rows establish exposure for the rating-rate report. */
import {readFile, stat} from 'node:fs/promises';
import {parseTransitionFeedback, TRANSITION_FEEDBACK} from '../web/transition-feedback.js';
import {validateTransitionPlanRecord, type TransitionPlanRecord} from '../web/transition-policy.js';
import type {PrecheckReport} from '../web/mix-precheck-data.js';

export const REPLAY_HANDOVER = 'em.transition-handover.v1';
type Status = PrecheckReport['status'];
export type Measure = number | string | boolean | null;
export type Measures = Readonly<Record<string, Measure>>;
export interface ReplayEntry {
  readonly line: number;
  readonly plan: TransitionPlanRecord;
  readonly handover: boolean;
  readonly status: Status | null;
  readonly measures: Measures | null;
  readonly fromGain: number;
  readonly capturedGain: boolean;
  /** Window start for the outgoing analysis (null uses the merged song). */
  readonly fromWindow: number | null;
}
export interface InvalidRow {readonly line: number; readonly error: string}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/** Stable dotted paths keep the old/new values of each measurement independently diffable. */
export function flattenMeasures(value: unknown): Measures {
  if (!object(value)) throw new Error('Expected a measurement object.');
  const out: Record<string, Measure> = Object.create(null);
  function visit(v: unknown, path: string, depth: number): void {
    if (depth > 5) throw new Error('Measurement nesting exceeds its limit.');
    if (object(v)) {
      for (const [k, child] of Object.entries(v)) {
        if (!/^[A-Za-z][A-Za-z0-9]*$/.test(k)) throw new Error('Invalid measurement key.');
        visit(child, path ? path + '.' + k : k, depth + 1);
      }
    } else if (v === null || typeof v === 'boolean' || typeof v === 'string' || typeof v === 'number' && Number.isFinite(v)) out[path] = v;
    else throw new Error('Invalid measurement value.');
  }
  visit(value, '', 0);
  return out;
}
export function parseReplayRow(value: unknown, line: number): ReplayEntry {
  if (!object(value)) throw new Error('Expected a journal object.');
  const base = {line, handover: false, measures: null, fromGain: 1, capturedGain: false, fromWindow: null};
  if (value.version === TRANSITION_FEEDBACK) {
    const e = parseTransitionFeedback(value);
    return {...base, plan: e.plan, status: e.measured?.status ?? null};
  }
  if (value.version !== REPLAY_HANDOVER) return {...base, plan: validateTransitionPlanRecord(value), status: null};
  if (value.kind !== 'handover' && value.kind !== 'precheck') throw new Error('Expected a handover or precheck.');
  const plan = validateTransitionPlanRecord(value.plan);
  const measured = value.measured;
  if (measured != null && (!object(measured) || !['pass','warn','fail','unavailable'].includes(String(measured.status)))) throw new Error('Invalid handover verdict.');
  const gain = value.fromGain ?? 1, window = value.fromWindow ?? null;
  if (typeof gain !== 'number' || !(gain > 0 && gain <= 4)) throw new Error('Invalid captured A gain.');
  if (window !== null && (typeof window !== 'number' || !Number.isSafeInteger(window) || window < 0)) throw new Error('Invalid A analysis window.');
  return {...base, plan, handover: value.kind === 'handover', status: object(measured) ? measured.status as Status : null,
    measures: object(measured) && measured.measurements != null ? flattenMeasures(measured.measurements) : null,
    fromGain: gain, capturedGain: value.fromGain != null, fromWindow: window};
}
export async function readReplayJournal(file: string): Promise<(ReplayEntry | InvalidRow)[]> {
  const info = await stat(file);
  if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error('Expected a journal file of at most 8 MiB.');
  const rows: (ReplayEntry | InvalidRow)[] = [];
  const lines = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    if (rows.length >= 8192) throw new Error('Journal exceeds 8192 entries.');
    try {
      if (Buffer.byteLength(line) > 32 * 1024) throw new Error('Journal row exceeds 32 KiB.');
      rows.push(parseReplayRow(JSON.parse(line), i + 1));
    } catch (e) { rows.push({line: i + 1, error: message(e)}); }
  }
  return rows;
}
