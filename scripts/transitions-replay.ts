/** Rebuild the selected transition and compare the offline pre-check with its original row. */
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inlineMixPrecheck} from '../web/mix-precheck-inline.js';
import type {PrecheckRuntime} from '../web/mix-precheck-data.js';
import {openReplayPack, replayPack, selectedPlanReplay, type SongLookup} from './transitions-replay-audio.js';
import {flattenMeasures, readReplayJournal, type InvalidRow, type ReplayEntry, type Measure} from './transitions-replay-journal.js';
import {generateReplayFixtures} from './transitions-replay-fixtures.js';

type Delta = {field: string; before?: Measure; after?: Measure};
export interface ReplayResult {
  readonly line: number; readonly planId?: string;
  readonly outcome: 'changed' | 'unchanged' | 'no baseline' | 'not replayable';
  readonly reason: string; readonly recordedVerdict?: ReplayEntry['status']; readonly currentVerdict?: ReplayEntry['status'];
  readonly recordedMeasures?: boolean; readonly gainSource?: 'recorded' | 'assumed unity'; readonly changes?: readonly Delta[];
}
export async function replayJournal(rows: readonly (ReplayEntry | InvalidRow)[], lookup: SongLookup, evaluate: PrecheckRuntime = inlineMixPrecheck): Promise<ReplayResult[]> {
  const prepare = selectedPlanReplay(lookup);
  const results: ReplayResult[] = [];
  for (const row of rows) {
    if ('error' in row) {
      results.push({line: row.line, outcome: 'not replayable', reason: row.error});
      continue;
    }
    const id = {line: row.line, planId: row.plan.id};
    try {
      const request = await prepare(row);
      const report = await evaluate(request);
      const current = report.evaluation?.measurements ? flattenMeasures(report.evaluation.measurements) : null;
      const changes: Delta[] = [];
      if (row.status !== null && row.status !== report.status) changes.push({field: 'verdict', before: row.status, after: report.status});
      if (row.measures !== null) {
        for (const field of Object.keys(row.measures).sort()) {
          const before = row.measures[field], after = current?.[field];
          // Ignore platform round-off only. Categorical changes and missing vs null stay distinct.
          if (before === after || typeof before === 'number' && typeof after === 'number' &&
            Math.abs(before - after) <= 1e-9 * Math.max(1, Math.abs(before), Math.abs(after))) continue;
          changes.push({field, ...(before !== undefined ? {before} : {}), ...(after !== undefined ? {after} : {})});
        }
      }
      results.push({...id, outcome: changes.length ? 'changed' : row.status !== null || row.measures !== null ? 'unchanged' : 'no baseline',
        recordedVerdict: row.status, currentVerdict: report.status, reason: report.reason, recordedMeasures: row.measures !== null,
        gainSource: row.capturedGain ? 'recorded' : 'assumed unity', changes});
    } catch (error) {
      results.push({...id, outcome: 'not replayable', reason: error instanceof Error ? error.message : String(error)});
    }
  }
  return results;
}

export const GOLDEN_JOURNAL = fileURLToPath(new URL('../../fixtures/transition-replay/golden.jsonl', import.meta.url));
const USAGE = `Usage: npm run transitions:replay -- --golden
       npm run transitions:replay -- --journal FILE --pack DIRECTORY

One JSON object per nonblank line: an em.transition-plan.v1, em.transition-feedback.v1,
or {version:"em.transition-handover.v1",kind:"handover",plan,measured:{status,measurements},fromGain,fromWindow}.
Use kind "precheck" for attempted plans that did not complete a handover.
measurements contains the original evaluator fields that were recorded. fromGain and
fromWindow are optional (defaults: native A at unity, merged song analysis). Legacy feedback
has verdicts only. Replay pins the selected recipe and cue frames, then renders and checks it.
Native PCM16 pack WAVs must match the recorded hashes and playback sample rate.
The JSON output is read-only. Exit 0 = completed without differences, 2 = recorded differences,
1 = invalid arguments, input, or entries that could not be replayed.`;
export async function runReplay(args: readonly string[]): Promise<number> {
  if (args.length === 1 && args[0] === '--help') { console.log(USAGE); return 0; }
  let journal: string, lookup: SongLookup;
  if (args.length === 1 && args[0] === '--golden') {
    journal = GOLDEN_JOURNAL;
    const {files} = generateReplayFixtures();
    lookup = await replayPack(async name => {
      const bytes = files.get(name);
      if (!bytes) throw new Error('Missing generated file: ' + name);
      return bytes;
    });
  } else {
    if (args.length !== 4 || new Set([args[0], args[2]]).size !== 2 ||
      ![args[0], args[2]].every(a => a === '--journal' || a === '--pack')) throw new Error(USAGE);
    journal = args[args.indexOf('--journal') + 1]!;
    lookup = await openReplayPack(args[args.indexOf('--pack') + 1]!);
  }
  const results = await replayJournal(await readReplayJournal(journal), lookup);
  console.log(JSON.stringify({scope: 'selected plan; native outgoing recording', entries: results}, null, 2));
  return results.some(r => r.outcome === 'not replayable') ? 1 : results.some(r => r.outcome === 'changed') ? 2 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runReplay(process.argv.slice(2)).then(code => {process.exitCode = code;}, e => {
    console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1;
  });
}
