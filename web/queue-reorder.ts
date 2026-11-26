/**
 * EMF-S23 queue reorder suggestion (`queue-reorder@1`). Read-only maths: given the queue, the playing song and a pair
 * score, it finds the order of the movable queue entries that maximises the summed pair score along the set path
 * (playing song -> head -> ... -> last). It never changes the queue; the Studio shows the suggestion with before/after
 * totals and only the owner's Apply sends ordinary manual `reorderQueue` commands.
 *
 * Fixed entries: the playing song is never in the queue and never moves; when a Next is armed, a handover is prepared or
 * scheduled, the queue head stays first. Pair score = the best stage-1 model score of the engine's candidates for the pair
 * (engine-hooks@1 `scorePair`); a pair with no candidate counts as 0 and is listed as unscored. Up to EXACT_LIMIT movable
 * entries are solved exactly (Held-Karp dynamic programme); above it a greedy path improved by 2-opt is used and the
 * result is marked approximate. Ties keep the current order. A higher modelled total is not a listening result.
 */
export const QUEUE_REORDER_VERSION = 'queue-reorder@1' as const;
export const QUEUE_REORDER_LIMITS = Object.freeze({exact: 12, maxMovable: 40, epsilon: 1e-9});

export interface QueueEntryLike { readonly commandId: string; readonly trackId: string }
/** Pair score for (from -> to), or null when the pair has no candidate or could not be scored. */
export type PairScore = (fromId: string, toId: string) => number | null;
export interface ReorderInput {
  readonly queue: readonly QueueEntryLike[];
  /** The playing song (first node of the path), or null when nothing plays. */
  readonly playingId: string | null;
  /** True when a Next is armed or a handover is being prepared or scheduled: the head never moves. */
  readonly headFixed: boolean;
  readonly score: PairScore;
}
export interface ReorderSuggestion {
  readonly version: typeof QUEUE_REORDER_VERSION;
  readonly method: 'exact' | 'approximate' | 'none';
  /** Current and suggested queue (command ids), each the whole queue. */
  readonly current: readonly string[];
  readonly suggested: readonly string[];
  readonly before: number;
  readonly after: number;
  readonly changed: boolean;
  /** Number of queue entries that may move. */
  readonly movable: number;
  readonly unscored: readonly {readonly fromId: string; readonly toId: string}[];
  readonly reason: string;
}
export interface ReorderStep { readonly queueCommandId: string; readonly toIndex: number }

const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;

/** Summed pair score along `[playing?, ...tracks]`; unscored pairs count 0. */
export function pathScore(playingId: string | null, trackIds: readonly string[], score: PairScore): number {
  const path = playingId ? [playingId, ...trackIds] : [...trackIds];
  let total = 0;
  for (let i = 0; i + 1 < path.length; i++) total += score(path[i]!, path[i + 1]!) ?? 0;
  return total;
}

/**
 * Exact best open path over `nodes` (indices into the weight matrix) starting after `start` (or anywhere when null).
 * Returns the order of `nodes`. Ties are broken towards the lexicographically smallest index sequence, so the result is
 * deterministic.
 */
export function heldKarp(n: number, w: (i: number, j: number) => number, start: ((j: number) => number) | null): number[] {
  if (n === 0) return [];
  const full = 1 << n, NEG = -Infinity;
  const best = new Float64Array(full * n).fill(NEG);
  const prev = new Int16Array(full * n).fill(-1);
  for (let j = 0; j < n; j++) best[(1 << j) * n + j] = start ? start(j) : 0;
  for (let mask = 1; mask < full; mask++) {
    for (let j = 0; j < n; j++) {
      const v = best[mask * n + j]!;
      if (!(mask & (1 << j)) || v === NEG) continue;
      for (let k = 0; k < n; k++) {
        if (mask & (1 << k)) continue;
        const next = mask | (1 << k), cand = v + w(j, k), at = next * n + k;
        if (cand > best[at]! + QUEUE_REORDER_LIMITS.epsilon) { best[at] = cand; prev[at] = j; }
      }
    }
  }
  let end = 0;
  for (let j = 1; j < n; j++) if (best[(full - 1) * n + j]! > best[(full - 1) * n + end]! + QUEUE_REORDER_LIMITS.epsilon) end = j;
  const order: number[] = [];
  for (let mask = full - 1, j = end; j >= 0;) { order.push(j); const p = prev[mask * n + j]!; mask &= ~(1 << j); j = p; }
  return order.reverse();
}

/** Greedy nearest-neighbour path improved by 2-opt segment reversals until no strict gain remains (bounded passes). */
function greedyTwoOpt(n: number, w: (i: number, j: number) => number, start: ((j: number) => number) | null): number[] {
  const left = new Set(Array.from({length: n}, (_, i) => i));
  const order: number[] = [];
  let last = -1;
  while (left.size) {
    let pick = -1, value = -Infinity;
    for (const k of left) { const v = last < 0 ? (start ? start(k) : 0) : w(last, k); if (v > value + QUEUE_REORDER_LIMITS.epsilon) { value = v; pick = k; } }
    order.push(pick); left.delete(pick); last = pick;
  }
  const total = (o: readonly number[]): number => (start ? start(o[0]!) : 0) + o.slice(1).reduce((s, k, i) => s + w(o[i]!, k), 0);
  let current = total(order);
  for (let pass = 0; pass < 50; pass++) {
    let improved = false;
    for (let i = 0; i < n - 1; i++) for (let j = i + 1; j < n; j++) {
      const trial = [...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)];
      const t = total(trial);
      if (t > current + QUEUE_REORDER_LIMITS.epsilon) { order.splice(0, n, ...trial); current = t; improved = true; }
    }
    if (!improved) break;
  }
  return order;
}

export function suggestReorder(input: ReorderInput): ReorderSuggestion {
  const queue = input.queue, current = queue.map(e => e.commandId);
  const fixedCount = input.headFixed && queue.length ? 1 : 0;
  const fixed = queue.slice(0, fixedCount), movable = queue.slice(fixedCount);
  const unscoredSet = new Map<string, {fromId: string; toId: string}>();
  const memo = new Map<string, number>();
  const score = (a: string, b: string): number => {
    const key = `${a}\u0000${b}`;
    let v = memo.get(key);
    if (v === undefined) {
      const raw = input.score(a, b);
      v = raw === null || !Number.isFinite(raw) ? 0 : raw;
      if (raw === null || !Number.isFinite(raw)) unscoredSet.set(key, {fromId: a, toId: b});
      memo.set(key, v);
    }
    return v;
  };
  const scored: PairScore = (a, b) => score(a, b);
  const before = r6(pathScore(input.playingId, queue.map(e => e.trackId), scored));
  const base = {version: QUEUE_REORDER_VERSION, current, movable: movable.length};
  if (movable.length < 2) {
    return {...base, method: 'none', suggested: current, before, after: before, changed: false, unscored: [...unscoredSet.values()],
      reason: movable.length === 0 ? 'Nothing in the queue can move.' : 'Only one queue entry can move; the order is already the only one.'};
  }
  if (movable.length > QUEUE_REORDER_LIMITS.maxMovable) {
    return {...base, method: 'none', suggested: current, before, after: before, changed: false, unscored: [...unscoredSet.values()],
      reason: `More than ${QUEUE_REORDER_LIMITS.maxMovable} movable songs; no suggestion.`};
  }
  const anchor = fixed.length ? fixed[0]!.trackId : input.playingId;
  const ids = movable.map(e => e.trackId);
  const w = (i: number, j: number): number => score(ids[i]!, ids[j]!);
  const start = anchor ? (j: number): number => score(anchor, ids[j]!) : null;
  const exact = movable.length <= QUEUE_REORDER_LIMITS.exact;
  const order = exact ? heldKarp(movable.length, w, start) : greedyTwoOpt(movable.length, w, start);
  const candidate = [...fixed, ...order.map(i => movable[i]!)];
  const after = r6(pathScore(input.playingId, candidate.map(e => e.trackId), scored));
  const better = after > before + 1e-6;
  const suggested = better ? candidate.map(e => e.commandId) : current;
  return {...base, method: exact ? 'exact' : 'approximate', suggested, before, after: better ? after : before, changed: better,
    unscored: [...unscoredSet.values()],
    reason: better ? `Modelled total ${before.toFixed(3)} -> ${after.toFixed(3)} (${exact ? 'exact best order' : 'approximate: greedy plus 2-opt'}).`
      : `The current order already has the best modelled total (${before.toFixed(3)}${exact ? '' : ', approximate search'}).`};
}

/**
 * Sequential `reorderQueue` moves that turn `current` into `target` (both whole queues of the same command ids). Each
 * step applies to the queue as left by the previous step; entries already in place are never sent.
 */
export function reorderSteps(current: readonly string[], target: readonly string[]): ReorderStep[] {
  if (current.length !== target.length || [...current].sort().join('\u0000') !== [...target].sort().join('\u0000')) {
    throw new Error('The suggestion no longer matches the queue.');
  }
  const work = [...current], steps: ReorderStep[] = [];
  for (let i = 0; i < target.length; i++) {
    if (work[i] === target[i]) continue;
    const from = work.indexOf(target[i]!);
    const [entry] = work.splice(from, 1);
    work.splice(i, 0, entry!);
    steps.push({queueCommandId: target[i]!, toIndex: i});
  }
  return steps;
}
/** Applies steps the way the control model does (for tests and the Apply guard). */
export function applySteps(current: readonly string[], steps: readonly ReorderStep[]): string[] {
  let work = [...current];
  for (const s of steps) {
    const rest = work.filter(id => id !== s.queueCommandId);
    rest.splice(s.toIndex, 0, s.queueCommandId);
    work = rest;
  }
  return work;
}
