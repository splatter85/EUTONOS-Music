// EMF-S23: blind A/B protocol (seeded order, hidden labels, strict records, stats), the PC choice file, the relay route
// (which rebuilds the priors), A/B input to the bounded learner and the read-only preferences report.
// Engineering evidence only: counts of choices are never a listening result (listening NOT TESTED).
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import test, {type TestContext} from 'node:test';
import {createPhoneRelay, LIMITS, type EncoderProcess} from '../scripts/phone-relay.js';
import {AbChoiceFile, AbChoiceFileError} from '../scripts/ab-choice-file.js';
import {TransitionPriorsFile} from '../scripts/transition-priors-file.js';
import {buildPreferencesReport, formatPreferencesReport, runPreferences} from '../scripts/transitions-preferences.js';
import {DjSettingsFile} from '../scripts/dj-settings-file.js';
import {
  AB_CHOICE_VERSION, AB_LIMITS, AB_PROTOCOL, abOrderOf, abStats, AbRound, makeAbChoice, parseAbChoice, parseAbChoiceLines, type AbCandidate,
  type AbChoiceRecord,
} from '../web/ab-protocol.js';
import {AbChoiceStore} from '../web/ab-choice-store.js';
import {
  AB_WEIGHTS, armPosterior, buildPriorSnapshot, DEFAULT_PRIOR_HASH, defaultPriorSnapshot, descriptorOfAbCandidate, LEARNING_POLICY, meanTerm,
  parsePriorSnapshot, selectionFor, serializePriorSnapshot, thompsonTerms,
} from '../web/engine-learning.js';
import {defaultDjSettings, settingsStamp} from '../web/dj-settings.js';

const sha = (n: number): string => n.toString(16).padStart(64, '0');
const PAIR = `${sha(1)}:${sha(2)}`;
const TOKEN = '0123456789abcdef0123456789abcdef';
const DJ = 'http://127.0.0.1:4173';
const blendC: AbCandidate = {key: 'blend|b12|e3|x0', recipe: 'blend', overlapBars: 16, tempo: 'native', exitSection: 'outro', entrySection: 'intro'};
const fadeC: AbCandidate = {key: 'fallback-crossfade|b1|e3|x0', recipe: 'fallback-crossfade', overlapBars: 1, tempo: 'native', exitSection: 'outro', entrySection: 'intro'};
const when = (i: number): Date => new Date(Date.UTC(2026, 10, 25, 9, 0, i));
/** A decided record whose winner is `winner` (the slot is derived from the seeded order). */
function decided(winner: 0 | 1 | null, seed: number, i: number, cands: readonly [AbCandidate, AbCandidate] = [blendC, fadeC], pair = PAIR): AbChoiceRecord {
  const order = abOrderOf(seed);
  const choice = winner === null ? 'none' : order[0] === winner ? 'first' : 'second';
  return makeAbChoice({pair, candidates: cands, band: 'normal', seed, choice, settings: null, at: when(i)});
}

// ---------- protocol ----------
test('A/B order is seeded and deterministic; both orders occur over seeds', () => {
  for (let s = 0; s < 50; s++) assert.deepEqual(abOrderOf(s), abOrderOf(s));
  const firsts = new Set(Array.from({length: 64}, (_, s) => abOrderOf(s)[0]));
  assert.deepEqual([...firsts].sort(), [0, 1], 'both slot orders appear');
});

test('AbRound: labels stay hidden until the choice, then the keys are revealed; one choice per round', () => {
  const items = [{spec: {key: blendC.key}}, {spec: {key: fadeC.key}}] as const;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const round = new AbRound(PAIR, items, seed);
    const before = round.view();
    assert.equal(before.revealed, false);
    assert.deepEqual(before.slots.map(s => s.label), ['Clip 1', 'Clip 2']);
    assert.deepEqual(before.slots.map(s => s.key), [null, null], 'no candidate key before the choice');
    assert.ok(!JSON.stringify(before).includes('blend') && !JSON.stringify(before).includes('crossfade'), 'nothing names a candidate');
    const behind = [round.slotCandidate(0).spec.key, round.slotCandidate(1).spec.key];
    assert.deepEqual(behind, round.order.map(i => items[i].spec.key));
    round.choose('second');
    const after = round.view();
    assert.equal(after.revealed, true);
    assert.deepEqual(after.slots.map(s => s.key), behind);
    assert.throws(() => round.choose('first'), /already decided/);
  }
  assert.throws(() => new AbRound(PAIR, [items[0], items[0]], 1), /two different/);
});

test('em.ab-choice.v1: exact fields, winner derived from order and choice, tampering refused, no free text', () => {
  const stamp = settingsStamp(defaultDjSettings());
  for (const seed of [7, 8, 9, 10]) for (const choice of ['first', 'second', 'none'] as const) {
    const r = makeAbChoice({pair: PAIR, candidates: [blendC, fadeC], band: 'normal', seed, choice, settings: stamp, at: when(seed)});
    assert.equal(r.version, AB_CHOICE_VERSION); assert.equal(r.protocol, AB_PROTOCOL);
    assert.deepEqual(Object.keys(r).sort(), ['at', 'band', 'candidates', 'choice', 'id', 'order', 'pair', 'seed', 'settings', 'version', 'winner'].concat(['protocol']).sort());
    assert.deepEqual(r.order, abOrderOf(seed));
    assert.equal(r.winner, choice === 'none' ? null : [blendC, fadeC][r.order[choice === 'first' ? 0 : 1]]!.key);
    assert.deepEqual(parseAbChoice(JSON.parse(JSON.stringify(r))), r, 'round trip');
  }
  const r = decided(0, 11, 11);
  const tampers: Record<string, unknown>[] = [
    {...r, winner: fadeC.key}, {...r, order: [r.order[1], r.order[0]]}, {...r, id: 'ab-0000000000000000'}, {...r, note: 'nice'},
    {...r, seed: r.seed + 1}, {...r, choice: 'both'}, {...r, pair: `${sha(1)}:${sha(1)}`},
    {...r, candidates: [{...blendC, recipe: 'fallback-cut'}, fadeC]}, {...r, candidates: [blendC, blendC]},
    {...r, candidates: [{...blendC, tempo: 'warp'}, fadeC]}, {...r, settings: {hello: 1}}];
  for (const bad of tampers) assert.throws(() => parseAbChoice(bad), /A\/B choice|A\/B candidate/, JSON.stringify(bad).slice(0, 80));
  const lines = parseAbChoiceLines(`${JSON.stringify(r)}\nnot json\n${JSON.stringify({...r, winner: 'x'})}\n\n`);
  assert.deepEqual([lines.entries.length, lines.lines, lines.skipped], [1, 3, 2]);
});

test('abStats: totals, slot check, families; under five decisive choices is insufficient', () => {
  const few = [decided(0, 1, 1), decided(0, 2, 2), decided(null, 3, 3)];
  const s = abStats(few);
  assert.deepEqual([s.total, s.decisive, s.none, s.pairs, s.insufficient], [3, 2, 1, 1, true]);
  assert.ok(s.families.every(f => f.insufficient));
  const many = Array.from({length: 8}, (_, i) => decided(0, 20 + i, 20 + i));
  const m = abStats([...many, ...many]);
  assert.equal(m.total, 8, 'one record per id');
  assert.equal(m.insufficient, false);
  const blendFam = m.families.find(f => f.family.startsWith('blend'))!;
  assert.deepEqual([blendFam.wins, blendFam.losses, blendFam.insufficient], [8, 0, false]);
  assert.equal(m.firstSlotWins, many.filter(r => r.choice === 'first').length);
  assert.deepEqual(abStats([...many].reverse()), abStats(many), 'order independent');
});

// ---------- learning with A/B input ----------
test('learning: no A/B input gives byte-identical snapshots (defaults unchanged)', () => {
  assert.equal(buildPriorSnapshot({ratings: []}).hash, DEFAULT_PRIOR_HASH);
  assert.equal(buildPriorSnapshot({ratings: [], abChoices: []}).hash, DEFAULT_PRIOR_HASH);
  assert.equal(serializePriorSnapshot(buildPriorSnapshot({ratings: [], abChoices: []})), serializePriorSnapshot(defaultPriorSnapshot()));
  assert.ok(!('ab' in defaultPriorSnapshot().source));
});

test('learning: A/B wins move the winner within the ±20% bound; shared arms and no-preference add nothing; deterministic', () => {
  const wins = Array.from({length: 60}, (_, i) => decided(0, 100 + i, i));
  const s = buildPriorSnapshot({ratings: [], abChoices: wins});
  assert.equal(s.source.ab, 60); assert.equal(s.source.abWeights, AB_WEIGHTS.version);
  assert.equal(s.global.n, 0, 'A/B never touches the global mean');
  assert.equal(serializePriorSnapshot(parsePriorSnapshot(JSON.parse(serializePriorSnapshot(s)))), serializePriorSnapshot(s), 'round trip');
  assert.equal(serializePriorSnapshot(buildPriorSnapshot({ratings: [], abChoices: [...wins].reverse()})), serializePriorSnapshot(s), 'order independent');
  assert.equal(serializePriorSnapshot(buildPriorSnapshot({ratings: [], abChoices: [...wins, ...wins]})), serializePriorSnapshot(s), 'one per id');
  const dB = descriptorOfAbCandidate(blendC, 'normal'), dF = descriptorOfAbCandidate(fadeC, 'normal');
  const winner = armPosterior(s, 'family:blend', dB.context), loser = armPosterior(s, 'family:fallback-crossfade', dF.context);
  assert.ok(winner.mean > 0.5 && loser.mean < 0.5, `winner ${winner.mean}, loser ${loser.mean}`);
  assert.ok(winner.mean <= AB_WEIGHTS.winner + 1e-9, 'a win counts at most like a "like" rating (0.75)');
  assert.ok(meanTerm(s, dB) > 0 && meanTerm(s, dF) < 0);
  for (const d of [dB, dF]) assert.ok(Math.abs(meanTerm(s, d)) <= LEARNING_POLICY.bound + 1e-12);
  let maxAbs = 0;
  const rand = (() => { let a = 9; return () => { a = (a * 16807) % 2147483647; return a / 2147483647; }; })();
  for (let k = 0; k < 1000; k++) for (const t of thompsonTerms(s, [dB, dF], rand)) maxAbs = Math.max(maxAbs, Math.abs(t));
  assert.ok(maxAbs <= LEARNING_POLICY.bound + 1e-12, `Thompson term ${maxAbs}`);
  // The shared arms (tempo:native, the same entry/exit sections) get no credit either way.
  assert.equal(s.arms['tempo:native'], undefined, 'shared arm skipped');
  // 'none' adds nothing.
  const none = buildPriorSnapshot({ratings: [], abChoices: Array.from({length: 10}, (_, i) => decided(null, 300 + i, i))});
  assert.equal(none.hash, DEFAULT_PRIOR_HASH, 'no-preference choices leave the snapshot at the defaults');
});

test('learning: the booth Learning switch is the off switch (no learned selection, explore cap unchanged)', () => {
  for (let n = 0; n < 8; n++) {
    const history = Array.from({length: n}, () => 'auto' as const);
    assert.equal(selectionFor(history, false, true), 'explore', 'learning off never selects "learned"');
    assert.equal(selectionFor(history, false, false), 'auto');
  }
  // With learning on, the existing cap still allows at most 1 explore in 4.
  const kinds: ('auto' | 'explore' | 'learned')[] = [];
  for (let i = 0; i < 40; i++) kinds.push(selectionFor(kinds, true, true));
  for (let i = 0; i + 4 <= kinds.length; i++) assert.ok(kinds.slice(i, i + 4).filter(k => k === 'explore').length <= 1);
});

// ---------- the PC file ----------
const tmp = async (t: TestContext): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'eutonos ab '));
  t.after(async () => { await rm(root, {recursive: true, force: true}); });
  return root;
};
test('file: append validates, deduplicates by id, reads one record per id and refuses links', async t => {
  const root = await tmp(t);
  const file = new AbChoiceFile(root);
  assert.deepEqual((await file.read()).entries, []);
  const a = decided(0, 1, 1), b = decided(1, 2, 2);
  assert.equal((await file.append(a)).duplicate, false);
  assert.equal((await file.append(JSON.parse(JSON.stringify(a)))).duplicate, true);
  assert.equal((await file.append(b)).lines, 2);
  await assert.rejects(file.append({...a, winner: 'x'}), (e: unknown) => e instanceof AbChoiceFileError && e.code === 'invalid');
  const read = await file.read();
  assert.deepEqual(read.entries.map(e => e.id), [a.id, b.id]);
  const lines = (await readFile(join(root, 'local', 'transition-ab', 'choices.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 2);
  const linked = await tmp(t), outside = join(linked, 'outside');
  await mkdir(outside); await mkdir(join(linked, 'root'));
  let canLink = true;
  try { await symlink(outside, join(linked, 'root', 'local'), process.platform === 'win32' ? 'junction' : 'dir'); } catch { canLink = false; }
  if (canLink) await assert.rejects(new AbChoiceFile(join(linked, 'root')).append(a), (e: unknown) => e instanceof AbChoiceFileError && e.code === 'unsafe');
  else t.diagnostic('directory links are unavailable here: link refusal NOT exercised');
});

// ---------- relay ----------
function http(port: number, path: string, options: {method?: string; headers?: Record<string, string>; body?: string} = {}): Promise<{status: number | undefined; body: string}> {
  return new Promise((resolve, reject) => {
    const outgoing = request({hostname: '127.0.0.1', port, path, method: options.method ?? 'GET', setHost: false,
      headers: {host: `127.0.0.1:${port}`, ...options.headers}}, incoming => {
      const chunks: Buffer[] = [];
      incoming.on('data', (c: Buffer) => chunks.push(c));
      incoming.on('end', () => resolve({status: incoming.statusCode, body: Buffer.concat(chunks).toString('utf8')}));
      incoming.on('error', reject);
    });
    outgoing.on('error', reject);
    outgoing.end(options.body);
  });
}
const djHeaders = {origin: DJ, 'x-relay-token': TOKEN, 'content-type': 'application/json'};
async function relay(t: TestContext): Promise<{port: number; root: string}> {
  const root = await tmp(t);
  await writeFile(join(root, 'package.json'), '{"private":true}');
  const encoder = (): EncoderProcess => ({stdin: new PassThrough(), stdout: new PassThrough(), kill: () => undefined, on: () => undefined});
  const created = createPhoneRelay({root, feedbackRoot: root, token: TOKEN, spawnEncoder: encoder});
  t.after(async () => { await created.close(); });
  created.server.listen(0, '127.0.0.1');
  await once(created.server, 'listening');
  const address = created.server.address();
  assert.ok(address && typeof address !== 'string');
  return {port: address.port, root};
}

test('relay /api/dj/ab: token and DJ origin required; POST appends, deduplicates and rebuilds the priors; GET returns stats', async t => {
  const {port, root} = await relay(t);
  assert.equal((await http(port, '/api/dj/ab', {headers: {origin: DJ}})).status, 401);
  assert.equal((await http(port, '/api/dj/ab', {headers: {origin: 'https://pc.tail1.ts.net', 'x-relay-token': TOKEN}})).status, 403);
  assert.equal((await http(port, '/api/dj/ab', {method: 'DELETE', headers: djHeaders})).status, 405);
  assert.equal((await http(port, '/api/ab', {headers: {origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin'}})).status, 404, 'no phone route');
  const empty = JSON.parse((await http(port, '/api/dj/ab', {headers: djHeaders})).body) as Record<string, any>;
  assert.equal(empty.version, 'em.ab-choice-log.v1'); assert.equal(empty.stats.insufficient, true); assert.deepEqual(empty.entries, []);
  const r = decided(0, 5, 5);
  const first = await http(port, '/api/dj/ab', {method: 'POST', headers: djHeaders, body: JSON.stringify(r)});
  assert.equal(first.status, 200); assert.equal(JSON.parse(first.body).duplicate, false);
  const prior = await new TransitionPriorsFile(root).read();
  assert.ok(prior, 'the priors were rebuilt after the A/B choice');
  assert.equal(prior!.source.ab, 1);
  const again = await http(port, '/api/dj/ab', {method: 'POST', headers: djHeaders, body: JSON.stringify(r)});
  assert.equal(JSON.parse(again.body).duplicate, true);
  const bad = await http(port, '/api/dj/ab', {method: 'POST', headers: djHeaders, body: JSON.stringify({...r, winner: 'x'})});
  assert.equal(bad.status, 400); assert.equal(JSON.parse(bad.body).error, 'invalid-ab-choice'); assert.ok(!bad.body.includes(root));
  assert.equal((await http(port, '/api/dj/ab', {method: 'POST', headers: djHeaders, body: 'x'.repeat(LIMITS.abBytes + 10)})).status, 413);
  const seen = JSON.parse((await http(port, '/api/dj/ab', {headers: djHeaders})).body) as Record<string, any>;
  assert.equal(seen.entries.length, 1); assert.equal(seen.stats.total, 1);
});

test('store: an A/B choice is queued without a relay, then sent once the relay answers', async t => {
  const {port, root} = await relay(t);
  const mem = new Map<string, string>();
  const storage = {getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }};
  const offline = new AbChoiceStore({endpoint: null, storage});
  const r = decided(1, 6, 6);
  assert.equal(await offline.record(r), 'local');
  assert.equal(offline.pending, 1);
  let saved = 0;
  const withOrigin = ((input: string, init?: RequestInit) => fetch(input, {...init, headers: {...(init?.headers as Record<string, string>), origin: DJ}})) as typeof fetch;
  const online = new AbChoiceStore({endpoint: `http://127.0.0.1:${port}/api/dj/ab`, token: TOKEN, storage, fetch: withOrigin, onSaved: () => { saved++; }});
  assert.equal(online.pending, 1, 'the queued choice survives a reload');
  await online.flush();
  assert.equal(online.pending, 0); assert.equal(saved, 1);
  assert.equal((await new AbChoiceFile(root).read()).entries[0]!.id, r.id);
  await assert.rejects(online.record({...r, winner: 'x'} as AbChoiceRecord), /A\/B choice/);
});

// ---------- the read-only report ----------
test('transitions:preferences: explicit insufficient-data state, A/B counts, learning switch, writes nothing', async t => {
  const root = await tmp(t);
  const empty = await buildPreferencesReport(root);
  assert.equal(empty.ab.total, 0); assert.equal(empty.ab.insufficient, true); assert.equal(empty.ratings.insufficient, true);
  const text = formatPreferencesReport(empty).join('\n');
  assert.match(text, /insufficient data/);
  assert.match(text, /not a listening result/);
  const file = new AbChoiceFile(root);
  for (let i = 0; i < 6; i++) await file.append(decided(0, 40 + i, 40 + i));
  await new DjSettingsFile(root).write({learning: {mode: 'manual', value: 'off'}});
  const report = await buildPreferencesReport(root);
  assert.equal(report.ab.total, 6); assert.equal(report.ab.insufficient, false);
  assert.equal(report.prior.ab, 6);
  assert.equal(report.learning.on, false);
  assert.match(formatPreferencesReport(report).join(' '), /Learning is OFF/);
  assert.equal(report.abWeights.winner, 0.75); assert.ok(report.abWeights.winner <= 1 && report.abWeights.loser >= 0);
  const out: string[] = [];
  assert.equal(await runPreferences(['--root', root, '--json'], line => out.push(line)), 0);
  assert.equal(JSON.parse(out.join('\n')).version, 'em.transition-preferences-report.v1');
  assert.equal(await runPreferences(['--bogus'], () => undefined), 1);
  assert.equal(AB_LIMITS.minGroup, 5);
});
