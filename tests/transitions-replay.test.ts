import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {generateReplayFixtures} from '../scripts/transitions-replay-fixtures.js';
import {openReplayPack, replayPack, selectedPlanReplay} from '../scripts/transitions-replay-audio.js';
import {parseReplayRow, readReplayJournal, REPLAY_HANDOVER, type ReplayEntry} from '../scripts/transitions-replay-journal.js';
import {GOLDEN_JOURNAL, replayJournal} from '../scripts/transitions-replay.js';
import {buildReport, formatReport} from '../scripts/transitions-report.js';
import {chooseSetTransition, setTransitionRecord} from '../src/mix-transition.js';
import {inlineMixPrecheck} from '../web/mix-precheck-inline.js';
import {makeTransitionFeedback} from '../web/transition-feedback.js';
import {makeTransitionPlanRecord} from '../web/transition-policy.js';

const golden = await readReplayJournal(GOLDEN_JOURNAL);
const entries = golden.filter((r): r is ReplayEntry => 'plan' in r);
const fixture = generateReplayFixtures();
const lookup = await replayPack(async name => {
  const bytes = fixture.files.get(name);
  assert.ok(bytes); return bytes;
});

test('pinned synthetic selected plans reproduce every recorded verdict and measurement across all five gap bands', async () => {
  assert.equal(golden.length, 7); assert.equal(entries.length, 7);
  assert.deepEqual(new Set(entries.map(e => e.plan.tempo.band)), new Set(['normal','stretched','meet','bridge','reset']));
  assert.deepEqual(entries.map(e => e.status), ['fail','warn','fail','pass','pass','fail','fail']);
  assert.equal(entries.every(e => !e.handover && !e.plan.recipe.includes('cut')), true);
  const results = await replayJournal(entries, lookup);
  for (const row of results) {
    assert.equal(row.outcome, 'unchanged', JSON.stringify(row)); assert.deepEqual(row.changes, []);
  }
  assert.equal(entries[0]!.plan.recipe, 'blend');
  assert.ok((entries[2]!.measures!['safety.truePeakDbtp'] as number) > -1);
  const last = entries.at(-1)!.plan;
  assert.equal(last.recipe, 'fallback-layered-entry'); assert.equal(last.entryStyle?.lastRung, true); assert.equal(last.overlapBars, 2);
});

test('the production explore draw returns the same golden recipe and coordinates for its recorded seed', async () => {
  const entry = entries[1]!, record = entry.plan;
  const req = await selectedPlanReplay(lookup)(entry);
  const draw = () => chooseSetTransition({
    from: {asset: req.from.asset, analysis: req.analysis.from, frames: req.from.buffer.length},
    to: {asset: req.to.asset, analysis: req.analysis.to, frames: req.to.buffer.length, channels: req.to.buffer.numberOfChannels},
    sampleRate: record.sampleRate, earliestFrame: 32000, boundary: {bars: 4, anchorBar: 0}, explore: {seed: record.seed!},
  });
  const a = draw(); assert.deepEqual(draw(), a); assert.notEqual(a.kind, 'unavailable');
  if (a.kind === 'unavailable') throw Error(a.reason);
  assert.equal(a.plan.recipe, record.recipe); assert.equal(a.plan.fromExitFrame, record.from.exitFrame);
  assert.equal(a.plan.toEntryFrame, record.to.entryFrame); assert.deepEqual(a.menu, record.menu);
});

test('recorded owner choices preserve out-of-band brake and a non-midpoint meeting tempo during replay', async () => {
  const prepare = selectedPlanReplay(lookup);
  const pair = await prepare(entries[3]!); // 90 -> 118
  const hot = await prepare(entries[6]!); // 128 -> 90
  const seed = 9;
  for (const recipe of ['brake', 'meet-in-middle'] as const) {
    const meet = recipe === 'meet-in-middle', outgoing = meet ? hot : pair;
    const from = outgoing.from, to = pair.to;
    const choice = chooseSetTransition({
      from: {asset:from.asset, analysis:outgoing.analysis.from, frames:from.buffer.length},
      to: {asset:to.asset, analysis:pair.analysis.to, frames:to.buffer.length, channels:to.buffer.numberOfChannels},
      sampleRate:16000, earliestFrame:32000, boundary:{bars:meet ? 2 : 4, anchorBar:0}, explore:{seed},
      options:{recipe, ...(meet ? {choreography:{name:'mid-carve' as const, overlapBars:4, swapMs:250}} : {})},
    });
    assert.ok(choice.kind === 'analyzed'); assert.equal(choice.plan.recipe, recipe);
    const plan = setTransitionRecord(choice, {id:from.asset.id, sha256:from.asset.file.sha256},
      {id:to.asset.id, sha256:to.asset.file.sha256, frames:to.buffer.length}, 16000, 'manual', seed);
    if (meet) assert.ok(Math.abs(plan.tempo.meetBpm! - Math.sqrt(plan.from.bpm * plan.to.bpm)) > 0.1);
    else assert.ok(!choice.policy!.recipes.includes('brake'));
    const request = await prepare(parseReplayRow(plan, 1));
    assert.equal(request.plan.recipe, recipe);
    assert.equal(request.plan.fromExitFrame, choice.plan.fromExitFrame); assert.equal(request.plan.toEntryFrame, choice.plan.toEntryFrame);
    if (meet) assert.ok(request.plan.kind === 'mix' && request.plan.meet?.bpm === plan.tempo.meetBpm);
    assert.notEqual((await inlineMixPrecheck(request)).status, 'unavailable');
  }
});

test('a stricter simulated evaluator changes only the affected entry and names old/new verdict and measure', async () => {
  const selected = [entries[3]!, {...entries[4]!, measures: {truePeakDbtp: entries[4]!.measures!.truePeakDbtp!}}];
  const results = await replayJournal(selected, lookup, async request => {
    const original = await inlineMixPrecheck(request);
    if (request.plan.recipe !== 'fallback-tone-dissolve') return original;
    const evaluation = original.evaluation, m = evaluation?.measurements;
    assert.ok(evaluation && m && m.truePeakDbtp !== null);
    // Simulate a changed peak estimator (+1 dB) and a stricter ceiling for this recipe.
    return {...original, status: 'fail', reason: 'test-only peak ceiling', evaluation: {...evaluation,
      verdict: 'fail', measurements: {...m, truePeakDbtp: m.truePeakDbtp + 1}}};
  });
  assert.equal(results[0]!.planId, selected[0]!.plan.id); assert.equal(results[0]!.outcome, 'changed');
  const peak = selected[0]!.measures!.truePeakDbtp as number;
  assert.deepEqual(results[0]!.changes, [{field:'verdict', before:'pass', after:'fail'}, {field:'truePeakDbtp', before:peak, after:peak+1}]);
  assert.equal(results[1]!.outcome, 'unchanged');
});

test('disk pack resolves verified bytes per entry; missing songs and corrupt lines leave other legacy rows replayable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eutonos-replay-'));
  try {
    for (const [path, bytes] of fixture.files) {
      if (path.endsWith('replay-128.wav')) continue;
      const dest = join(directory, path); await mkdir(dirname(dest), {recursive:true}); await writeFile(dest, bytes);
    }
    const pass = entries[3]!, feedback = makeTransitionFeedback({plan:pass.plan, rating:'like', device:'pc', at:'2026-01-01T00:00:00Z',
      measured:{status:'pass', reason:'historical', fallbackAfterFailedChecks:null}});
    const file = join(directory, 'journal.jsonl');
    await writeFile(file, [JSON.stringify(entries[2]!.plan), 'bad json', JSON.stringify(pass.plan), JSON.stringify(feedback)].join('\n'));
    const rows = await readReplayJournal(file);
    const results = await replayJournal(rows, await openReplayPack(directory));
    assert.deepEqual(results.map(r => r.outcome), ['not replayable','not replayable','no baseline','unchanged']);
    assert.equal(results[0]!.line, 1); assert.match(results[0]!.reason!, /missing|not found|ENOENT/i);
    assert.equal(results[2]!.planId, pass.plan.id); assert.equal(results[3]!.recordedMeasures, false);
    assert.equal(results[3]!.gainSource, 'assumed unity');
    const path = join(directory, 'audio', pass.plan.from.id + '.wav');
    const bytes = Buffer.from(fixture.files.get('audio/' + pass.plan.from.id + '.wav')!);
    bytes[bytes.length-1] = bytes[bytes.length-1]! ^ 1; await writeFile(path, bytes);
    await assert.rejects((await openReplayPack(directory))(pass.plan.from), /SHA-256/);
  } finally { await rm(directory, {recursive:true, force:true}); }
});

test('Node CLI reports exit 0, 2 or 1 and gives unreplayable rows priority over changed rows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eutonos-replay-cli-'));
  try {
    for (const [name, bytes] of fixture.files) {
      const path = join(directory, name);
      await mkdir(dirname(path), {recursive:true}); await writeFile(path, bytes);
    }
    const file = join(directory, 'journal.jsonl'), entry = entries[3]!;
    const script = fileURLToPath(new URL('../scripts/transitions-replay.js', import.meta.url));
    async function run(rows: unknown[]) {
      await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n'));
      const result = spawnSync(process.execPath, [script, '--pack', directory, '--journal', file], {encoding:'utf8'});
      assert.ifError(result.error); assert.equal(result.stderr, '');
      return {exit: result.status, entries: JSON.parse(result.stdout).entries};
    }
    const row = (status: string) => ({version:REPLAY_HANDOVER, kind:'precheck', plan:entry.plan, measured:{status}});
    assert.equal((await run([row('pass')])).exit, 0);
    assert.equal((await run([row('fail')])).exit, 2);
    const {id:_id, version:_version, ...original} = entry.plan;
    const differentRate = makeTransitionPlanRecord({...original, sampleRate:44100});
    const mixed = await run([row('fail'), differentRate]);
    assert.equal(mixed.exit, 1); assert.equal(mixed.entries[0].outcome, 'changed');
    assert.equal(mixed.entries[1].outcome, 'not replayable'); assert.match(mixed.entries[1].reason, /sample rates differ/);
  } finally { await rm(directory, {recursive:true, force:true}); }
});

test('report uses recorded badges/rungs and distinct completed plan IDs by played arm for rating rates', () => {
  const seed = entries[3]!.plan;
  const {version: _version, id: _id, ...fields} = seed;
  const plan = makeTransitionPlanRecord({...fields, engine:{version:'pair-search@1', mode:'live', rung:'L0', badge:'checked',
    table:null, unsure:[], versions:{}}});
  const old = makeTransitionFeedback({plan, rating:'dislike', device:'pc', at:'2026-01-01T00:00:00Z'});
  const latest = makeTransitionFeedback({plan, rating:'like', device:'pc', at:'2026-01-02T00:00:00Z'});
  const played = (p: typeof plan) => parseReplayRow({version:REPLAY_HANDOVER, kind:'handover', plan:p}, 1);
  const rows = [played(plan), played(plan), played(seed), played(entries[4]!.plan), entries[2]!];
  const report = buildReport([latest, old], {lines:2, skipped:0}, rows);
  assert.deepEqual(report.armRatingRates, [
    {arm:'fallback-filter-dissolve', handovers:1, distinctPlans:1, ratedPlans:0, rate:0},
    {arm:'fallback-tone-dissolve', handovers:3, distinctPlans:2, ratedPlans:1, rate:0.5},
  ]);
  assert.equal(report.groups['confidence (engine badge)']![0]!.key, 'checked');
  assert.equal(report.groups['ladder rung']![0]!.key, 'L0');
  assert.match(formatReport(report), /1\/2 \(50%\)/);
  assert.equal(buildReport([old], {lines:1, skipped:0}, [entries[0]!]).armRatingRates, null);
  assert.equal(buildReport([old], {lines:2, skipped:1}, rows).armRatingRates, null);
  assert.equal(buildReport([old], {lines:1, skipped:0}, [...rows, {line:2,error:'invalid'}]).armRatingRates, null);
});
