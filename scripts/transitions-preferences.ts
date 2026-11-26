/**
 * `npm run transitions:preferences`: read-only report of what the learner has to go on (EMF-S23).
 *
 *   - blind A/B choices (local/transition-ab/choices.jsonl): totals, slot-order check, per-family wins and losses;
 *   - ratings (local/transition-ratings/ratings.jsonl): per-arm counts and posterior means from the same snapshot builder
 *     the relay uses, with A/B choices folded in by ab-weights@1;
 *   - the booth Learning switch (local/dj-settings/settings.json) and the pin count (local/transition-pins/pins.json).
 *
 * Any group under 5 samples prints "insufficient data" instead of a number. Counts are counts of owner choices and
 * ratings, never a listening result. Writes nothing.
 *
 *   --root DIR  use DIR instead of the repository root (tests)
 *   --json      print one JSON object instead of text
 */
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AB_LIMITS, abStats, type AbStats} from '../web/ab-protocol.js';
import {AB_WEIGHTS, armSummaries, buildPriorSnapshot, LEARNING_POLICY, type ArmSummary} from '../web/engine-learning.js';
import {resolveDjSettings} from '../web/dj-settings.js';
import {AbChoiceFile} from './ab-choice-file.js';
import {DjSettingsFile} from './dj-settings-file.js';
import {defaultFeedbackRoot, FeedbackFile} from './transition-feedback-file.js';
import {TransitionPinFile} from './transition-pins-file.js';

export const PREFERENCES_REPORT_VERSION = 'em.transition-preferences-report.v1' as const;
export interface PreferencesReport {
  readonly version: typeof PREFERENCES_REPORT_VERSION;
  readonly minGroup: number;
  readonly learning: {readonly on: boolean | null; readonly policy: string; readonly bound: number; readonly exploreCap: {readonly window: number; readonly max: number}};
  readonly abWeights: typeof AB_WEIGHTS;
  readonly ab: AbStats & {readonly lines: number; readonly skipped: number};
  readonly ratings: {readonly plans: number; readonly skipped: number; readonly insufficient: boolean};
  readonly prior: {readonly hash: string; readonly ratings: number; readonly ab: number};
  readonly arms: readonly ArmSummary[];
  readonly pins: {readonly active: number; readonly problem: string | null};
  readonly notes: readonly string[];
}

export async function buildPreferencesReport(root: string): Promise<PreferencesReport> {
  const min = AB_LIMITS.minGroup;
  const ratings = await new FeedbackFile(root).read();
  const ab = await new AbChoiceFile(root).read();
  let learningOn: boolean | null = null;
  try { learningOn = resolveDjSettings((await new DjSettingsFile(root).read()).settings).learning; } catch { learningOn = null; }
  let pins = {active: 0, problem: null as string | null};
  try { pins = {active: Object.values((await new TransitionPinFile(root).read()).pins).filter(p => p.active).length, problem: null}; }
  catch (error) { pins = {active: 0, problem: error instanceof Error ? error.message.slice(0, 120) : 'unreadable'}; }
  const snapshot = buildPriorSnapshot(ab.entries.length ? {ratings: ratings.entries, abChoices: ab.entries} : {ratings: ratings.entries});
  return {version: PREFERENCES_REPORT_VERSION, minGroup: min,
    learning: {on: learningOn, policy: LEARNING_POLICY.version, bound: LEARNING_POLICY.bound, exploreCap: {...LEARNING_POLICY.exploreCap}},
    abWeights: AB_WEIGHTS,
    ab: {...abStats(ab.entries, min), lines: ab.lines, skipped: ab.skipped},
    ratings: {plans: snapshot.source.ratings, skipped: ratings.skipped, insufficient: snapshot.source.ratings < min},
    prior: {hash: snapshot.hash, ratings: snapshot.source.ratings, ab: snapshot.source.ab ?? 0},
    arms: armSummaries(snapshot, min), pins,
    notes: ['Counts of owner choices and ratings; not a listening result.',
      `Learning moves each candidate by at most ±${Math.round(LEARNING_POLICY.bound * 100)}% and explores at most ${LEARNING_POLICY.exploreCap.max} in ${LEARNING_POLICY.exploreCap.window} handovers; A/B choices count through ${AB_WEIGHTS.version} (winner-only arms ${AB_WEIGHTS.winner}, loser-only arms ${AB_WEIGHTS.loser}, shared arms skipped).`,
      ...(learningOn === false ? ['Learning is OFF in the booth: the live DJ ignores these priors until it is switched back on.'] : [])]};
}

export function formatPreferencesReport(r: PreferencesReport): string[] {
  const lines: string[] = [];
  const ins = 'insufficient data';
  lines.push(`Transition preferences (${r.version}); groups under ${r.minGroup} samples print "${ins}".`);
  lines.push(`Learning: ${r.learning.on === null ? 'unknown (settings unreadable)' : r.learning.on ? 'on' : 'OFF'} (${r.learning.policy}, bound ±${Math.round(r.learning.bound * 100)}%). Active pins: ${r.pins.active}${r.pins.problem ? ` (pins unreadable: ${r.pins.problem})` : ''}.`);
  lines.push(`Blind A/B (${r.ab.protocol}): ${r.ab.total} choice(s) over ${r.ab.pairs} pair(s), ${r.ab.decisive} decisive, ${r.ab.none} no preference${r.ab.skipped ? `, ${r.ab.skipped} unreadable line(s) skipped` : ''}.`);
  lines.push(r.ab.insufficient ? `  Overall: ${ins} (${r.ab.decisive} decisive of ${r.minGroup} needed).`
    : `  Slot check: clip 1 won ${r.ab.firstSlotWins} of ${r.ab.decisive} decisive choices.`);
  for (const f of r.ab.families) lines.push(`  ${f.family}: shown ${f.shown}, ${f.insufficient ? ins : `won ${f.wins}, lost ${f.losses}`}`);
  lines.push(`Ratings: ${r.ratings.plans} rated plan(s)${r.ratings.skipped ? `, ${r.ratings.skipped} unreadable line(s) skipped` : ''}${r.ratings.insufficient ? ` (${ins})` : ''}. Prior ${r.prior.hash} (${r.prior.ratings} ratings, ${r.prior.ab} A/B).`);
  for (const a of r.arms) lines.push(`  ${a.arm}: n=${a.ratings} ${a.small ? ins : `posterior ${a.posteriorMean} (prior ${a.priorMean})`}`);
  if (!r.arms.length) lines.push(`  No arm has data: ${ins}.`);
  for (const n of r.notes) lines.push(n);
  return lines;
}

export async function runPreferences(args: readonly string[], out: (line: string) => void = line => console.log(line)): Promise<number> {
  let root = defaultFeedbackRoot, json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--root' && args[i + 1]) root = resolve(args[++i]!);
    else if (args[i] === '--json') json = true;
    else { out('Usage: node dist/scripts/transitions-preferences.js [--json] [--root DIR]'); return 1; }
  }
  const report = await buildPreferencesReport(root);
  if (json) out(JSON.stringify(report, null, 2)); else for (const line of formatPreferencesReport(report)) out(line);
  return 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPreferences(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
