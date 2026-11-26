/**
 * `npm run transitions:priors`: rebuild, show or delete the learner's prior snapshot (`em.transition-prior.v1`,
 * engine increment 6) in `local/transition-priors/priors.json`.
 *
 *   (no flag)  rebuild from local/transition-ratings/ratings.jsonl plus any EMF-S23 blind A/B choices in
 *              local/transition-ab/choices.jsonl (deterministic: same inputs, same bytes)
 *   --show     print the stored snapshot's hash and arm summary without writing
 *   --delete   delete the snapshot; the engine returns to its defaults until the next rebuild
 *   --root DIR use DIR instead of the repository root (tests)
 *
 * The relay also rebuilds the snapshot after each accepted rating. Nothing here was heard; listening is NOT TESTED.
 */
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {armSummaries, DEFAULT_PRIOR_HASH} from '../web/engine-learning.js';
import {defaultFeedbackRoot, FeedbackFile} from './transition-feedback-file.js';
import {TransitionPriorsFile} from './transition-priors-file.js';
import {AbChoiceFile} from './ab-choice-file.js';

export async function runPriors(args: readonly string[], out: (line: string) => void = line => console.log(line)): Promise<number> {
  let root = defaultFeedbackRoot, action: 'rebuild' | 'show' | 'delete' = 'rebuild';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--root' && args[i + 1]) root = resolve(args[++i]!);
    else if (args[i] === '--show') action = 'show';
    else if (args[i] === '--delete') action = 'delete';
    else { out('Usage: node dist/scripts/transition-priors.js [--show | --delete] [--root DIR]'); return 1; }
  }
  const priors = new TransitionPriorsFile(root);
  if (action === 'delete') {
    const removed = await priors.remove();
    out(removed ? 'Deleted the prior snapshot; the engine uses its defaults until the next rebuild.' : 'No prior snapshot stored; the engine already uses its defaults.');
    return 0;
  }
  if (action === 'show') {
    const snapshot = await priors.read();
    if (!snapshot) { out(`No prior snapshot stored; defaults (${DEFAULT_PRIOR_HASH}).`); return 0; }
    out(`Prior snapshot ${snapshot.hash}: ${snapshot.source.ratings} rated plans (${snapshot.mapping}).`);
    for (const a of armSummaries(snapshot)) out(`  ${a.arm}: n=${a.ratings}${a.small ? ' [too small to read]' : ` posterior ${a.posteriorMean}`}`);
    return 0;
  }
  const stored = await new FeedbackFile(root).read();
  const ab = await new AbChoiceFile(root).read();
  const {snapshot, bytes} = await priors.rebuild(stored.entries, ab.entries);
  out(`Rebuilt the prior snapshot ${snapshot.hash} from ${snapshot.source.ratings} rated plans (${stored.skipped} unreadable line(s) skipped, ${snapshot.source.skipped} cut plan(s) ignored)`
    + `${snapshot.source.ab ? ` and ${snapshot.source.ab} blind A/B choice(s) (${snapshot.source.abWeights})` : ''}; ${bytes} bytes.`);
  return 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPriors(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
