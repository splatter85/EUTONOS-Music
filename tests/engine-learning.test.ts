/**
 * Transition engine increment 6 (learning, engine-learning@1): prior snapshot determinism, bounded Thompson terms, the
 * explore floor and cap, the PC snapshot file, the relay endpoint, the report and compatibility of older records.
 * Engineering evidence only: nothing here was heard (listening NOT TESTED).
 */
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import test, {type TestContext} from 'node:test';
import {createPhoneRelay, type EncoderProcess} from '../scripts/phone-relay.js';
import {TransitionPriorsFile, TransitionPriorsFileError} from '../scripts/transition-priors-file.js';
import {runPriors} from '../scripts/transition-priors.js';
import {buildReport, formatReport} from '../scripts/transitions-report.js';
import {DEFAULT_SETTINGS_ID, defaultDjSettings, mergeDjSettings, resolveDjSettings, settingsStamp, isSettingsStamp} from '../web/dj-settings.js';
import {armKeys, armPosterior, armSummaries, buildPriorSnapshot, DEFAULT_PRIOR_HASH, defaultPriorSnapshot, descriptorOfRecord, floorWeights,
  LEARNING_POLICY, learnedMenuWeights, learnedRanking, learningRecord, meanTerm, parsePriorSnapshot, RATING_VALUE_MAP, selectionFor,
  serializePriorSnapshot, thompsonTerms, type ArmDescriptor, type SelectionKind} from '../web/engine-learning.js';
import {exploreMenuDraw, EXPLORE_MENU_POLICY, makeTransitionPlanRecord, validateTransitionPlanRecord, type TransitionPlanRecord} from '../web/transition-policy.js';
import {makeTransitionFeedback, parseTransitionFeedback, type TransitionFeedback} from '../web/transition-feedback.js';
import {isLearningRecord} from '../web/learning-record.js';
import type {ChoreographyParams} from '../web/eq-choreography.js';

function plan(overrides: Partial<Omit<TransitionPlanRecord, 'id' | 'version'>> = {}): TransitionPlanRecord {
  const choreography: ChoreographyParams = {name: 'tone-dissolve', overlapBars: 16, swapMs: 380};
  return makeTransitionPlanRecord({mode: 'auto', seed: null,
    versions: {policy: 'transition-policy@1', planner: 'p', analysis: 'a', choreography: 'eq-choreography@1', safety: 'transition-safety@1'},
    from: {id: 'song-a', sha256: 'aa', bpm: 124, exitFrame: 480000, exitBar: 33},
    to: {id: 'song-b', sha256: 'bb', bpm: 126, entryFrame: 96000, entrySeconds: 2, skippedFraction: 0.01, entryRank: 0},
    sampleRate: 48000, tempo: {gap: 126 / 124 - 1, band: 'normal', meetBpm: null}, recipe: 'blend', choreography,
    overlapBars: 16, why: ['test'], rejected: [], ...overrides});
}
const at = (i: number): string => new Date(Date.UTC(2026, 10, 16, 10, 0, i)).toISOString();
function fb(p: TransitionPlanRecord, rating: 'love' | 'like' | 'ok' | 'dislike', i: number, tags: string[] = []): TransitionFeedback {
  return makeTransitionFeedback({plan: p, rating, tags, device: 'pc', at: at(i)});
}
const blend = (seed: number) => plan({seed, mode: 'explore'});
const crossfade = (seed: number) => plan({seed, mode: 'explore', recipe: 'fallback-crossfade', choreography: null, overlapBars: 1});
const descBlend: ArmDescriptor = {key: 'blend', choreography: 'tone-dissolve', overlapBars: 16, entryStyle: null, tempoStrategy: 'native', context: {band: 'normal'}};
const descFade: ArmDescriptor = {key: 'fallback-crossfade', choreography: null, overlapBars: 1, entryStyle: null, tempoStrategy: 'native', context: {band: 'normal'}};

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

test('the rating map is a named, versioned constant and the snapshot is versioned', () => {
  assert.equal(RATING_VALUE_MAP.version, 'rating-map@1');
  assert.deepEqual({...RATING_VALUE_MAP.values}, {love: 1, like: 0.75, ok: 0.4, dislike: 0});
  const s = defaultPriorSnapshot();
  assert.equal(s.version, 'em.transition-prior.v1');
  assert.equal(s.mapping, 'rating-map@1');
  assert.equal(s.hash, DEFAULT_PRIOR_HASH);
  assert.equal(s.source.ratings, 0);
  assert.equal(LEARNING_POLICY.bound, 0.2);
  assert.deepEqual({...LEARNING_POLICY.exploreCap}, {window: 4, max: 1});
});

test('the same ratings, in any order, give identical snapshot bytes; a re-rating replaces the earlier one', () => {
  const ratings = [fb(blend(1), 'love', 1, ['great-blend']), fb(crossfade(2), 'dislike', 2, ['too-abrupt', 'bass-clash']), fb(blend(3), 'like', 3),
    fb(crossfade(4), 'ok', 4, ['too-long']), fb(blend(1), 'ok', 5)];
  const a = serializePriorSnapshot(buildPriorSnapshot({ratings}));
  const b = serializePriorSnapshot(buildPriorSnapshot({ratings: [...ratings].reverse()}));
  const c = serializePriorSnapshot(buildPriorSnapshot({ratings: [ratings[2]!, ratings[4]!, ratings[0]!, ratings[3]!, ratings[1]!]}));
  assert.equal(a, b); assert.equal(a, c);
  const parsed = parsePriorSnapshot(JSON.parse(a));
  assert.equal(serializePriorSnapshot(parsed), a, 'round trip keeps the bytes');
  assert.equal(parsed.source.ratings, 4, 'latest rating per plan');
  assert.equal(parsed.arms['family:blend']!.all.n, 2);
  assert.equal(parsed.arms['family:blend']!.all.s, 0.4 + 0.75, 'blend 1 re-rated ok (0.4) + blend 3 like (0.75)');
  assert.ok(parsed.calibration.some(c => c.tag === 'bass-clash' && c.label === 'defect'), 'defect tags become labelled calibration examples');
  assert.ok(!Object.keys(parsed.arms).some(k => k.includes('too-')), 'tags are never arm values');
  const tampered = {...JSON.parse(a) as Record<string, unknown>, global: {n: 99, s: 1}};
  assert.throws(() => parsePriorSnapshot(tampered), /Invalid transition prior snapshot/, 'a changed body fails its hash');
  assert.throws(() => parsePriorSnapshot({...JSON.parse(a) as Record<string, unknown>, version: 'em.transition-prior.v2'}), /Invalid/);
});

test('cut plans are never learned from and are refused on a learned menu', () => {
  const cut = plan({recipe: 'fallback-cut', choreography: null, overlapBars: null});
  assert.equal(descriptorOfRecord(cut), null);
  const s = buildPriorSnapshot({ratings: [fb(cut, 'love', 1)]});
  assert.equal(s.source.ratings, 0); assert.equal(s.source.skipped, 1);
  assert.throws(() => learnedMenuWeights(s, [{...descFade, key: 'fallback-cut'}], [1], 1, 0), /never on a learned menu/);
});

test('simulated ratings move the preferred arm in the expected direction and never past the bound', () => {
  const ratings: TransitionFeedback[] = [];
  for (let i = 0; i < 40; i++) { ratings.push(fb(blend(100 + i), 'love', i)); ratings.push(fb(crossfade(200 + i), 'dislike', 100 + i)); }
  const s = buildPriorSnapshot({ratings});
  const blendArm = armPosterior(s, 'family:blend', descBlend.context), fadeArm = armPosterior(s, 'family:fallback-crossfade', descFade.context);
  assert.ok(blendArm.mean > 0.85, `blend posterior ${blendArm.mean}`);
  assert.ok(fadeArm.mean < 0.15, `crossfade posterior ${fadeArm.mean}`);
  assert.ok(meanTerm(s, descBlend) > meanTerm(defaultPriorSnapshot(), descBlend));
  assert.ok(meanTerm(s, descFade) < meanTerm(defaultPriorSnapshot(), descFade));
  assert.ok(Math.abs(meanTerm(defaultPriorSnapshot(), descBlend)) < 1e-9, 'defaults are neutral');
  const random = rng(5);
  let maxAbs = 0;
  for (let k = 0; k < 2000; k++) for (const t of thompsonTerms(s, [descBlend, descFade], random)) maxAbs = Math.max(maxAbs, Math.abs(t));
  assert.ok(maxAbs <= LEARNING_POLICY.bound + 1e-12, `term ${maxAbs} within ±${LEARNING_POLICY.bound}`);
  // Menu: weights move by at most ±20% before the floor; the loved arm gains, the disliked one loses.
  const m = learnedMenuWeights(s, [descBlend, descFade], [1, 1], 42, 0);
  for (const w of m.weights) assert.ok(w >= 0.8 - 1e-9 && w <= 1.2 + 1e-9, `weight ${w}`);
  assert.ok(m.chances[0]! > 0.5 && m.chances[1]! < 0.5, `chances ${m.chances}`);
  assert.ok(m.chances[1]! >= 0.4 - 1e-3, 'variety stays: at most a 60/40 split for two equal styles');
  // L0: the term is at most 20% of the checked score range; a clearly better plan still wins.
  const r = learnedRanking(s, [descFade, descBlend], [0.9, 0.3], 7);
  for (const adj of r.adjustments) assert.ok(Math.abs(adj) <= LEARNING_POLICY.bound * 0.6 + 1e-9);
  assert.equal(r.chances[0], 1, 'a 0.6 lead cannot be overturned by a ±20% term');
  // Tags adjust a parameter (overlap preference), never an arm value.
  const tooLong = buildPriorSnapshot({ratings: Array.from({length: 12}, (_, i) => fb(blend(300 + i), 'ok', i, ['too-long']))});
  const longDesc = {...descBlend, key: 'x', choreography: null, tempoStrategy: 'y'};
  assert.ok(meanTerm(tooLong, {...longDesc, overlapBars: 16}) < meanTerm(tooLong, {...longDesc, overlapBars: 1}), 'too long shifts toward shorter overlaps');
});

test('no explore draw lands below the safety floor, with or without learned weights', () => {
  const s = buildPriorSnapshot({ratings: Array.from({length: 60}, (_, i) => fb(crossfade(500 + i), 'dislike', i))});
  const keys = ['blend', 'fallback-crossfade', 'fallback-echo-reset'];
  const descs = [descBlend, descFade, {...descFade, key: 'fallback-echo-reset'}];
  for (let seed = 0; seed < 300; seed++) {
    const m = learnedMenuWeights(s, descs, [1, 1, 1], seed, 0);
    const floored = floorWeights(m.weights), total = floored.reduce((a, b) => a + b, 0);
    const floor = EXPLORE_MENU_POLICY.floorShare * m.weights.reduce((a, b) => a + b, 0) / m.weights.length;
    for (const w of floored) assert.ok(w >= floor - 1e-6, `weight ${w} below floor ${floor}`);
    for (const c of m.chances) assert.ok(c >= EXPLORE_MENU_POLICY.floorShare / keys.length * 0.8 - 1e-3, `chance ${c}`);
    const draw = exploreMenuDraw(seed, 0, keys, m.weights);
    assert.ok(draw.index >= 0 && draw.index < keys.length);
    for (const w of draw.weights) assert.ok(w >= floor - 1e-6, `menu weight ${w} below floor ${floor}`);
    assert.ok(total > 0);
  }
});

test('the explore cap holds over a long seeded run (at most 1 explore draw in any 4 handovers)', () => {
  const random = rng(20261125);
  const history: SelectionKind[] = [];
  let explores = 0;
  for (let i = 0; i < 5000; i++) {
    let kind = selectionFor(history, true, true);
    if (kind === 'explore') explores++;
    if (random() < 0.15) kind = 'auto'; // a fallback to Auto is recorded as Auto
    history.push(kind);
  }
  for (let i = 0; i + 4 <= history.length; i++) assert.ok(history.slice(i, i + 4).filter(k => k === 'explore').length <= 1, `window at ${i}`);
  assert.ok(explores > 1000, `explore still happens (${explores})`);
  assert.equal(selectionFor([], false, true), 'explore', 'learning off keeps every handover an explore draw');
  assert.equal(selectionFor([], true, false), 'auto', 'explore off is deterministic Auto');
  assert.equal(selectionFor(['explore', 'learned', 'learned'], true, true), 'learned');
  assert.equal(selectionFor(['explore', 'learned', 'learned', 'learned'], true, true), 'explore');
});

test('the plan record carries the learning field; records without it keep their ids', () => {
  const s = buildPriorSnapshot({ratings: [fb(blend(1), 'love', 1)]});
  const learning = learningRecord({selection: 'learned', seed: 12, chance: 0.41234, snapshot: s, descriptor: descBlend, term: 0.05});
  assert.ok(isLearningRecord(learning));
  assert.equal(learning.mapping, 'rating-map@1');
  assert.equal(learning.prior.hash, s.hash);
  assert.deepEqual(learning.arms, armKeys(descBlend));
  const base = plan();
  const withLearning = plan({learning});
  assert.notEqual(withLearning.id, base.id);
  assert.deepEqual(validateTransitionPlanRecord(JSON.parse(JSON.stringify(withLearning))).learning, learning);
  assert.equal(validateTransitionPlanRecord(JSON.parse(JSON.stringify(base))).id, base.id, 'older records parse unchanged');
  assert.throws(() => validateTransitionPlanRecord({...JSON.parse(JSON.stringify(withLearning)), learning: {...learning, extra: 1}}));
  assert.throws(() => validateTransitionPlanRecord({...JSON.parse(JSON.stringify(withLearning)), learning: {...learning, chance: 2}}));
  const old = fb(base, 'like', 1);
  assert.equal(parseTransitionFeedback(JSON.parse(JSON.stringify(old))).planId, base.id, 'older feedback parses');
  const rated = buildPriorSnapshot({ratings: [fb(plan({learning: {...learning, context: {exit: 'outro', entry: 'intro'}}}), 'love', 2)]});
  assert.ok(Object.keys(rated.arms['family:blend']!.context).some(k => k.includes('exit=outro')), 'recorded context buckets are learned');
  assert.ok(!Object.keys(rated.arms['family:blend']!.context).some(k => k.includes('key=') || k.includes('energy=')), 'missing context is never invented');
});

test('older settings files and stamps still parse; learning is a booth setting (manual or DJ decides)', () => {
  const old = {version: 'em.dj-settings.v1', maxStretch: {mode: 'dj'}, styles: {mode: 'dj'}, pairSearch: {mode: 'dj'}};
  const merged = mergeDjSettings(defaultDjSettings(), old);
  assert.deepEqual(merged.learning, {mode: 'dj', value: 'on'});
  assert.equal(resolveDjSettings(defaultDjSettings()).learning, true, 'default on (with the 1-in-4 cap)');
  assert.equal(resolveDjSettings(mergeDjSettings(defaultDjSettings(), {learning: {mode: 'manual', value: 'off'}})).learning, false);
  assert.equal(settingsStamp(defaultDjSettings()).id, DEFAULT_SETTINGS_ID, 'the default stamp id is unchanged');
  const pinned = settingsStamp(mergeDjSettings(defaultDjSettings(), {learning: {mode: 'manual', value: 'off'}}));
  assert.ok(isSettingsStamp(JSON.parse(JSON.stringify(pinned))));
  assert.notEqual(pinned.id, DEFAULT_SETTINGS_ID);
  const oldStamp = JSON.parse(JSON.stringify(settingsStamp(defaultDjSettings()))) as {snapshot: Record<string, unknown>};
  assert.equal(oldStamp.snapshot.learning, undefined, 'DJ-decides learning is not in the stamp, so older stamps match');
  assert.ok(isSettingsStamp(oldStamp));
});

test('the PC snapshot file: atomic write, deleting it returns the defaults, symlinks and oversize files are refused', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eutonos priors '));
  t.after(() => rm(root, {recursive: true, force: true}));
  const file = new TransitionPriorsFile(root);
  assert.equal(await file.read(), null, 'no file: the engine uses its defaults');
  const ratings = [fb(blend(1), 'love', 1), fb(crossfade(2), 'dislike', 2)];
  const {snapshot} = await file.rebuild(ratings);
  const path = join(root, 'local', 'transition-priors', 'priors.json');
  const bytes = await readFile(path, 'utf8');
  assert.equal(bytes, serializePriorSnapshot(buildPriorSnapshot({ratings: [...ratings].reverse()})), 'same ratings, same bytes on disk');
  assert.equal((await file.read())!.hash, snapshot.hash);
  assert.equal(await file.remove(), true);
  assert.equal(await file.read(), null, 'deleted: defaults again');
  assert.equal(await file.remove(), false);
  await mkdir(join(root, 'local', 'transition-priors'), {recursive: true});
  await writeFile(path, 'x'.repeat(LEARNING_POLICY.maxSnapshotBytes + 10));
  await assert.rejects(file.read(), (e: unknown) => e instanceof TransitionPriorsFileError && e.code === 'too-large');
  await writeFile(path, '{"version":"em.transition-prior.v1"}');
  await assert.rejects(file.read(), (e: unknown) => e instanceof TransitionPriorsFileError && e.code === 'invalid');
  await rm(path);
  // The CLI rebuild, show and delete paths.
  const lines: string[] = [];
  assert.equal(await runPriors(['--root', root, '--show'], l => lines.push(l)), 0);
  assert.match(lines.at(-1)!, new RegExp(DEFAULT_PRIOR_HASH));
  assert.equal(await runPriors(['--root', root, '--delete'], l => lines.push(l)), 0);
  assert.equal(await runPriors(['--bogus'], l => lines.push(l)), 1);
  // Symlinks are refused (skipped when the OS does not allow creating one).
  const other = await mkdtemp(join(tmpdir(), 'eutonos priors target '));
  t.after(() => rm(other, {recursive: true, force: true}));
  const linkRoot = await mkdtemp(join(tmpdir(), 'eutonos priors link '));
  t.after(() => rm(linkRoot, {recursive: true, force: true}));
  await mkdir(join(linkRoot, 'local'), {recursive: true});
  try { await symlink(other, join(linkRoot, 'local', 'transition-priors'), 'junction'); }
  catch { t.diagnostic('symlink not permitted here; symlink refusal not exercised'); return; }
  const linked = new TransitionPriorsFile(linkRoot);
  await assert.rejects(linked.rebuild(ratings), (e: unknown) => e instanceof TransitionPriorsFileError && e.code === 'unsafe');
  await assert.rejects(stat(join(other, 'priors.json')), /ENOENT/, 'nothing written through the link');
});

const TOKEN = '0123456789abcdef0123456789abcdef';
const DJ = 'http://127.0.0.1:4173';
function http(port: number, path: string, options: {method?: string; headers?: Record<string, string>; body?: string} = {}): Promise<{status: number; body: string}> {
  return new Promise((resolve, reject) => {
    const outgoing = request({host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: options.headers}, incoming => {
      const chunks: Buffer[] = [];
      incoming.on('data', (c: Buffer) => chunks.push(c));
      incoming.on('end', () => resolve({status: incoming.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8')}));
    });
    outgoing.on('error', reject);
    outgoing.end(options.body);
  });
}
async function relay(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'eutonos priors relay '));
  await writeFile(join(root, 'package.json'), '{"private":true}');
  const encoder = (): EncoderProcess => { const stdin = new PassThrough(), stdout = new PassThrough(); return {stdin, stdout, kill: () => undefined, on: () => undefined}; };
  const created = createPhoneRelay({root, feedbackRoot: root, token: TOKEN, spawnEncoder: encoder});
  t.after(async () => { await created.close(); await rm(root, {recursive: true, force: true}); });
  created.server.listen(0, '127.0.0.1');
  await once(created.server, 'listening');
  const address = created.server.address();
  assert.ok(address && typeof address !== 'string');
  return {port: address.port, root};
}

test('relay: GET /api/dj/priors needs the token, serves null before any rating and the rebuilt snapshot after one', async t => {
  const {port, root} = await relay(t);
  const headers = {origin: DJ, 'x-relay-token': TOKEN, 'content-type': 'application/json'};
  assert.equal((await http(port, '/api/dj/priors', {headers: {origin: DJ}})).status, 401, 'no token');
  assert.equal((await http(port, '/api/dj/priors', {headers: {origin: 'https://pc.tail1.ts.net', 'x-relay-token': TOKEN}})).status, 403, 'phone origin');
  assert.equal((await http(port, '/api/dj/priors', {method: 'POST', headers, body: '{}'})).status, 405, 'read only');
  const empty = JSON.parse((await http(port, '/api/dj/priors', {headers})).body) as {version: string; snapshot: unknown};
  assert.deepEqual(empty, {version: 'em.transition-prior-response.v1', snapshot: null});
  const rating = fb(blend(1), 'love', 1);
  assert.equal((await http(port, '/api/dj/rating', {method: 'POST', headers, body: JSON.stringify(rating)})).status, 200);
  const served = JSON.parse((await http(port, '/api/dj/priors', {headers})).body) as {snapshot: unknown};
  const snapshot = parsePriorSnapshot(served.snapshot);
  assert.equal(snapshot.hash, buildPriorSnapshot({ratings: [rating]}).hash, 'rebuilt from the ratings file after the rating');
  await rm(join(root, 'local', 'transition-priors', 'priors.json'));
  assert.equal((JSON.parse((await http(port, '/api/dj/priors', {headers})).body) as {snapshot: unknown}).snapshot, null, 'deleted: defaults');
});

test('transitions:report prints a per-arm prior/posterior summary and refuses small groups', () => {
  const ratings: TransitionFeedback[] = [];
  for (let i = 0; i < 8; i++) ratings.push(fb(blend(700 + i), i % 2 ? 'love' : 'like', i));
  ratings.push(fb(crossfade(800), 'dislike', 50));
  const report = buildReport(ratings, {lines: ratings.length, skipped: 0});
  const arms = report.learning.arms;
  const fam = arms.find(a => a.arm === 'family:blend')!;
  assert.equal(fam.ratings, 8); assert.equal(fam.small, false);
  assert.ok(fam.posteriorMean > fam.priorMean, 'liked arm rises above its prior');
  assert.equal(arms.find(a => a.arm === 'family:fallback-crossfade')!.small, true);
  const text = formatReport(report);
  assert.match(text, /Learner arms/);
  assert.match(text, /family:fallback-crossfade.*too small to read/);
  assert.doesNotMatch(text, /family:fallback-crossfade[^\n]*posterior/);
  assert.equal(armSummaries(buildPriorSnapshot({ratings})).length, Object.keys(buildPriorSnapshot({ratings}).arms).length);
});
