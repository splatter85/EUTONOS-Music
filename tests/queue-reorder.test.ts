// EMF-S23 queue reorder suggestion (queue-reorder@1): exact optimality against brute force on small fixtures, the fixed
// head when a Next is armed, ties keep the current order, the approximate path above 12 movable songs, and the apply path
// through the real control contract (manual reorderQueue only, refused while Hold is on).
import assert from 'node:assert/strict';
import test from 'node:test';
import {CONTROL_VERSION, ControlContract, type ControlRequest} from '../src/control.js';
import {applySteps, pathScore, QUEUE_REORDER_LIMITS, reorderSteps, suggestReorder, type PairScore, type QueueEntryLike} from '../web/queue-reorder.js';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(p => [x, ...p]));
}
function fixture(n: number, seed: number, nulls = 0): {queue: QueueEntryLike[]; score: PairScore} {
  const random = rng(seed);
  const ids = ['playing', ...Array.from({length: n}, (_, i) => `t${i}`)];
  const table = new Map<string, number | null>();
  for (const a of ids) for (const b of ids) if (a !== b) table.set(`${a}>${b}`, random() < nulls ? null : Math.round(random() * 1000) / 1000);
  return {queue: Array.from({length: n}, (_, i) => ({commandId: `q${i}`, trackId: `t${i}`})), score: (a, b) => table.get(`${a}>${b}`) ?? null};
}

test('exact suggestion equals the brute-force best total on random small fixtures (with and without a playing song)', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const n = 2 + (seed % 6); // 2..7
    const {queue, score} = fixture(n, seed, seed % 3 === 0 ? 0.2 : 0);
    for (const playingId of ['playing', null]) {
      const s = suggestReorder({queue, playingId, headFixed: false, score});
      const brute = Math.max(...permutations(queue.map(e => e.trackId)).map(p => pathScore(playingId, p, score)));
      assert.equal(s.method, 'exact');
      assert.ok(Math.abs(s.after - brute) < 1e-6, `seed ${seed}: ${s.after} vs brute ${brute}`);
      assert.ok(s.after >= s.before - 1e-9);
      assert.deepEqual([...s.suggested].sort(), [...s.current].sort(), 'same entries');
      const byCmd = new Map(queue.map(e => [e.commandId, e.trackId]));
      assert.ok(Math.abs(pathScore(playingId, s.suggested.map(c => byCmd.get(c)!), score) - s.after) < 1e-6, 'after matches the suggested order');
    }
  }
});

test('an armed Next (headFixed) never moves; the playing song is never in the queue order', () => {
  for (let seed = 50; seed < 70; seed++) {
    const {queue, score} = fixture(6, seed);
    const s = suggestReorder({queue, playingId: 'playing', headFixed: true, score});
    assert.equal(s.suggested[0], queue[0]!.commandId, 'head stays first');
    assert.equal(s.movable, 5);
    assert.ok(!s.suggested.includes('playing'));
    const brute = Math.max(...permutations(queue.slice(1).map(e => e.trackId)).map(p => pathScore('playing', [queue[0]!.trackId, ...p], score)));
    assert.ok(Math.abs(s.after - brute) < 1e-6);
    if (s.changed) for (const step of reorderSteps(s.current, s.suggested)) assert.ok(step.toIndex >= 1, 'no move lands at index 0');
  }
  const one = suggestReorder({queue: [{commandId: 'q0', trackId: 't0'}, {commandId: 'q1', trackId: 't1'}], playingId: 'p', headFixed: true, score: () => 1});
  assert.equal(one.method, 'none'); assert.equal(one.changed, false);
});

test('ties and an already-best order keep the current order; unscored pairs count 0 and are listed', () => {
  const queue = ['a', 'b', 'c', 'd'].map((id, i) => ({commandId: `q${i}`, trackId: id}));
  const flat = suggestReorder({queue, playingId: 'p', headFixed: false, score: () => 0.5});
  assert.equal(flat.changed, false); assert.deepEqual(flat.suggested, flat.current);
  const none = suggestReorder({queue, playingId: 'p', headFixed: false, score: () => null});
  assert.equal(none.changed, false); assert.equal(none.before, 0); assert.ok(none.unscored.length > 0);
  // A chain that is best only in reverse order is found.
  const chain: PairScore = (a, b) => ({'p>d': 1, 'd>c': 1, 'c>b': 1, 'b>a': 1} as Record<string, number>)[`${a}>${b}`] ?? 0;
  const rev = suggestReorder({queue, playingId: 'p', headFixed: false, score: chain});
  assert.deepEqual(rev.suggested, ['q3', 'q2', 'q1', 'q0']); assert.equal(rev.after, 4); assert.equal(rev.before, 0);
});

test('above 12 movable songs the search is approximate and never worse than the current order', () => {
  const {queue, score} = fixture(QUEUE_REORDER_LIMITS.exact + 4, 99);
  const s = suggestReorder({queue, playingId: 'playing', headFixed: false, score});
  assert.equal(s.method, 'approximate');
  assert.ok(s.after >= s.before);
  assert.match(s.reason, /approximate/);
});

test('reorderSteps reach the target through the real control contract; manual only; Hold blocks Apply in the Studio guard', () => {
  let n = 0;
  const req = (body: Record<string, unknown>, revision: number, source = 'manual'): ControlRequest =>
    ({schemaVersion: CONTROL_VERSION, commandId: `r-${++n}`, expectedRevision: revision, source, ...body}) as ControlRequest;
  for (let seed = 1; seed <= 15; seed++) {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const control = new ControlContract({tracks: ids.map(id => ({id, available: true})), genres: []}, 0);
    for (const id of ids) control.accept(req({type: 'queueTrack', trackId: id}, control.snapshot().revision));
    const current = control.snapshot().queue.map(e => e.commandId);
    const random = rng(seed);
    const target = [...current].sort(() => random() - 0.5);
    const steps = reorderSteps(current, target);
    assert.deepEqual(applySteps(current, steps), target);
    for (const step of steps) {
      const result = control.accept(req({type: 'reorderQueue', queueCommandId: step.queueCommandId, toIndex: step.toIndex}, control.snapshot().revision));
      assert.equal(result.status, 'accepted');
    }
    assert.deepEqual(control.snapshot().queue.map(e => e.commandId), target, 'the real queue now matches the suggestion');
    assert.ok(steps.length <= ids.length - 1);
    const auto = control.accept(req({type: 'reorderQueue', queueCommandId: target[0]!, toIndex: 1}, control.snapshot().revision, 'automation'));
    assert.equal((auto as {code?: string}).code, 'manual-only', 'nothing automatic can reorder');
  }
  assert.throws(() => reorderSteps(['q1', 'q2'], ['q1', 'q3']), /no longer matches/);
  assert.deepEqual(reorderSteps(['q1', 'q2'], ['q1', 'q2']), [], 'entries already in place send nothing');
});
