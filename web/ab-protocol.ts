/**
 * EMF-S23 blind A/B (`blind-ab@1`): two engine candidates for one pair are previewed under neutral labels ("Clip 1",
 * "Clip 2") in a seeded random order; which candidate is which stays hidden until the owner chooses. The choice is stored
 * as one `em.ab-choice.v1` record (pair key, both candidate keys and coarse arms, seed, order, choice, booth settings
 * stamp, time). There is no free text. Records feed the learner through engine-learning AB_WEIGHTS and read-only stats.
 *
 * A choice is one owner preference between two previews; it says nothing about clips nobody chose between, and stats
 * built from it are counts, not a listening result. Pure data: no DOM, no audio, no Node APIs.
 */
import {descriptorOfCandidate, type CandidateLike} from './engine-learning.js';
import {isSettingsStamp, type SettingsStamp} from './dj-settings.js';
import {isPinPairKey} from './transition-pins.js';

export const AB_CHOICE_VERSION = 'em.ab-choice.v1' as const;
export const AB_PROTOCOL = 'blind-ab@1' as const;
export const AB_LIMITS = Object.freeze({keyChars: 160, recipeChars: 80, bandChars: 32, maxLineBytes: 8 * 1024, minGroup: 5});
export const AB_CHOICES = ['first', 'second', 'none'] as const;
export type AbChoiceValue = typeof AB_CHOICES[number];
/** Slot order: `[0, 1]` plays candidate 0 first; `[1, 0]` plays candidate 1 first. */
export type AbOrder = readonly [0, 1] | readonly [1, 0];

export interface AbCandidate {
  readonly key: string;
  readonly recipe: string;
  readonly overlapBars: number | null;
  readonly tempo: string;
  readonly exitSection: string | null;
  readonly entrySection: string | null;
}
export interface AbChoiceRecord {
  readonly version: typeof AB_CHOICE_VERSION;
  readonly protocol: typeof AB_PROTOCOL;
  /** `ab-` + FNV-1a of the pair, seed and time (the same choice is never stored twice). */
  readonly id: string;
  /** `<from audio sha256>:<to audio sha256>`, same key as a pin. */
  readonly pair: string;
  readonly candidates: readonly [AbCandidate, AbCandidate];
  readonly band: string | null;
  readonly seed: number;
  readonly order: AbOrder;
  /** Which slot the owner picked ('first' = Clip 1), or 'none' (no preference). */
  readonly choice: AbChoiceValue;
  /** Candidate key the choice points to; null for 'none'. Derived from `order` and `choice`, checked on parse. */
  readonly winner: string | null;
  readonly settings: SettingsStamp | null;
  readonly at: string;
}

const KEY = /^[a-z0-9|/._-]{1,160}$/;
const RECIPE = /^[a-z][a-z0-9/_-]{0,79}$/;
const SECTION = /^[a-z]{1,16}$/;
const TEMPO = ['native', 'stretch-b', 'meet', 'dual-ramp', 'native-rate'];
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const exactKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));

/** mulberry32: small, portable and seeded (the same seed gives the same order on every OS and browser). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const abOrderOf = (seed: number): AbOrder => seededRandom(seed)() < 0.5 ? [0, 1] : [1, 0];
export const newAbSeed = (random: () => number = Math.random): number => Math.floor(random() * 0x100000000) >>> 0;
export function winnerOf(candidates: readonly [AbCandidate, AbCandidate], order: AbOrder, choice: AbChoiceValue): string | null {
  if (choice === 'none') return null;
  return candidates[order[choice === 'first' ? 0 : 1]].key;
}
function fnv(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
export const abIdOf = (pair: string, seed: number, at: string, keys: readonly [string, string]): string =>
  `ab-${fnv(`${pair}|${seed}|${at}|${keys[0]}|${keys[1]}`)}${fnv(`${at}|${seed}|${pair}`)}`;

export function parseAbCandidate(value: unknown): AbCandidate {
  if (!isRec(value) || !exactKeys(value, ['key', 'recipe', 'overlapBars', 'tempo', 'exitSection', 'entrySection'])) throw new Error('A/B candidate: fields');
  const {key, recipe, overlapBars, tempo, exitSection, entrySection} = value;
  if (typeof key !== 'string' || !KEY.test(key)) throw new Error('A/B candidate: key');
  if (typeof recipe !== 'string' || !RECIPE.test(recipe) || recipe === 'cut' || recipe === 'fallback-cut') throw new Error('A/B candidate: recipe');
  if (!(overlapBars === null || (typeof overlapBars === 'number' && Number.isFinite(overlapBars) && overlapBars >= 0 && overlapBars <= 64))) throw new Error('A/B candidate: overlap');
  if (typeof tempo !== 'string' || !TEMPO.includes(tempo)) throw new Error('A/B candidate: tempo');
  for (const s of [exitSection, entrySection]) if (!(s === null || (typeof s === 'string' && SECTION.test(s)))) throw new Error('A/B candidate: section');
  return {key, recipe, overlapBars: overlapBars as number | null, tempo, exitSection: exitSection as string | null, entrySection: entrySection as string | null};
}
const AB_KEYS = ['version', 'protocol', 'id', 'pair', 'candidates', 'band', 'seed', 'order', 'choice', 'winner', 'settings', 'at'] as const;
/** Strict parse: exact fields, no free text, the winner must follow from order and choice, and the id from its inputs. */
export function parseAbChoice(value: unknown): AbChoiceRecord {
  if (!isRec(value) || !exactKeys(value, AB_KEYS)) throw new Error('A/B choice: fields');
  if (value.version !== AB_CHOICE_VERSION || value.protocol !== AB_PROTOCOL) throw new Error('A/B choice: version');
  if (!isPinPairKey(value.pair)) throw new Error('A/B choice: pair');
  if (!Array.isArray(value.candidates) || value.candidates.length !== 2) throw new Error('A/B choice: candidates');
  const candidates = [parseAbCandidate(value.candidates[0]), parseAbCandidate(value.candidates[1])] as const;
  if (candidates[0].key === candidates[1].key) throw new Error('A/B choice: two different candidates are needed');
  if (!(value.band === null || (typeof value.band === 'string' && /^[a-z0-9-]{1,32}$/.test(value.band)))) throw new Error('A/B choice: band');
  if (!Number.isSafeInteger(value.seed) || (value.seed as number) < 0 || (value.seed as number) > 0xffffffff) throw new Error('A/B choice: seed');
  const order = value.order;
  if (!Array.isArray(order) || order.length !== 2 || !((order[0] === 0 && order[1] === 1) || (order[0] === 1 && order[1] === 0))) throw new Error('A/B choice: order');
  if (order[0] !== abOrderOf(value.seed as number)[0]) throw new Error('A/B choice: order does not follow the seed');
  if (!(AB_CHOICES as readonly unknown[]).includes(value.choice)) throw new Error('A/B choice: choice');
  const winner = winnerOf(candidates, order as unknown as AbOrder, value.choice as AbChoiceValue);
  if (value.winner !== winner) throw new Error('A/B choice: winner does not follow order and choice');
  if (!(value.settings === null || isSettingsStamp(value.settings))) throw new Error('A/B choice: settings');
  if (typeof value.at !== 'string' || value.at.length > 40 || !Number.isFinite(Date.parse(value.at))) throw new Error('A/B choice: time');
  if (value.id !== abIdOf(value.pair, value.seed as number, value.at, [candidates[0].key, candidates[1].key])) throw new Error('A/B choice: id');
  return {version: AB_CHOICE_VERSION, protocol: AB_PROTOCOL, id: value.id as string, pair: value.pair, candidates, band: value.band as string | null,
    seed: value.seed as number, order: order as unknown as AbOrder, choice: value.choice as AbChoiceValue, winner,
    settings: value.settings as SettingsStamp | null, at: value.at};
}
export function parseAbChoiceLines(text: string): {entries: AbChoiceRecord[]; lines: number; skipped: number} {
  const entries: AbChoiceRecord[] = [];
  let lines = 0, skipped = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    lines++;
    try { entries.push(parseAbChoice(JSON.parse(line))); } catch { skipped++; }
  }
  return {entries, lines, skipped};
}

/** Minimal engine candidate view (engine-candidates@1 CandidateSpec). */
export interface AbSpecLike extends CandidateLike {
  readonly spec: CandidateLike['spec'] & {readonly key: string; readonly kind: string};
}
export function abCandidateOf(c: AbSpecLike): AbCandidate {
  if (c.spec.kind === 'cut') throw new Error('A cut is never offered in an A/B test.');
  return parseAbCandidate({key: c.spec.key, recipe: c.spec.recipe, overlapBars: c.spec.overlapBars, tempo: c.spec.tempo.strategy,
    exitSection: c.spec.exit.section, entrySection: c.spec.entry.section});
}
/** Builds a validated record (throws on anything malformed). */
export function makeAbChoice(input: {readonly pair: string; readonly candidates: readonly [AbCandidate, AbCandidate]; readonly band: string | null;
  readonly seed: number; readonly choice: AbChoiceValue; readonly settings: SettingsStamp | null; readonly at: Date}): AbChoiceRecord {
  const order = abOrderOf(input.seed);
  const at = input.at.toISOString();
  return parseAbChoice({version: AB_CHOICE_VERSION, protocol: AB_PROTOCOL,
    id: abIdOf(input.pair, input.seed, at, [input.candidates[0].key, input.candidates[1].key]), pair: input.pair,
    candidates: [input.candidates[0], input.candidates[1]], band: input.band, seed: input.seed, order: [order[0], order[1]], choice: input.choice,
    winner: winnerOf(input.candidates, order, input.choice), settings: input.settings, at});
}

/**
 * One blind A/B round. Before `choose`, `view()` exposes only neutral slot labels and `slotCandidate()` is the one way to
 * get a candidate (for playback); the UI must not print it. After `choose`, the view reveals which candidate was which.
 */
export class AbRound<T extends {readonly spec: {readonly key: string}}> {
  readonly order: AbOrder;
  private chosen: AbChoiceValue | null = null;
  constructor(readonly pair: string, private readonly items: readonly [T, T], readonly seed: number) {
    if (items[0].spec.key === items[1].spec.key) throw new Error('An A/B round needs two different candidates.');
    this.order = abOrderOf(seed);
  }
  get revealed(): boolean { return this.chosen !== null; }
  get choice(): AbChoiceValue | null { return this.chosen; }
  /** The candidate behind a slot (0 = Clip 1), for playback only. */
  slotCandidate(slot: 0 | 1): T { return this.items[this.order[slot]]; }
  /** What may be shown: neutral labels until the choice, then the keys. */
  view(): {readonly revealed: boolean; readonly slots: readonly [{label: string; key: string | null}, {label: string; key: string | null}]} {
    const key = (slot: 0 | 1): string | null => this.chosen === null ? null : this.slotCandidate(slot).spec.key;
    return {revealed: this.chosen !== null, slots: [{label: 'Clip 1', key: key(0)}, {label: 'Clip 2', key: key(1)}]};
  }
  choose(choice: AbChoiceValue): void {
    if (this.chosen !== null) throw new Error('This A/B round was already decided.');
    if (!(AB_CHOICES as readonly string[]).includes(choice)) throw new Error('Unknown A/B choice.');
    this.chosen = choice;
  }
  /** Candidates in stored order (index 0 and 1, not slot order). */
  get candidates(): readonly [T, T] { return this.items; }
}

// ---------------------------------------------------------------------------------------------
// Stats (read-only; counts, never a listening result)
// ---------------------------------------------------------------------------------------------
export interface AbFamilyStat { readonly family: string; readonly wins: number; readonly losses: number; readonly shown: number; readonly insufficient: boolean }
export interface AbStats {
  readonly protocol: typeof AB_PROTOCOL;
  readonly total: number; readonly decisive: number; readonly none: number;
  /** Times the first slot won among decisive choices (order bias check). */
  readonly firstSlotWins: number;
  readonly pairs: number;
  readonly families: readonly AbFamilyStat[];
  /** True when fewer than AB_LIMITS.minGroup decisive choices exist. */
  readonly insufficient: boolean;
}
export const familyOf = (c: AbCandidate): string => descriptorOfCandidate({spec: {recipe: c.recipe, overlapBars: c.overlapBars, tempo: {strategy: c.tempo},
  exit: {section: c.exitSection}, entry: {section: c.entrySection}}}, null).key;
/** Latest record per id; same records in any order give the same stats. */
export function abStats(records: readonly AbChoiceRecord[], minGroup: number = AB_LIMITS.minGroup): AbStats {
  const byId = new Map<string, AbChoiceRecord>();
  for (const r of records) byId.set(r.id, r);
  const list = [...byId.values()];
  const fam = new Map<string, {wins: number; losses: number; shown: number}>();
  const bump = (f: string, k: 'wins' | 'losses' | 'shown'): void => { const x = fam.get(f) ?? {wins: 0, losses: 0, shown: 0}; x[k]++; fam.set(f, x); };
  let decisive = 0, none = 0, firstSlotWins = 0;
  for (const r of list) {
    for (const c of r.candidates) bump(familyOf(c), 'shown');
    if (r.winner === null) { none++; continue; }
    decisive++;
    if (r.choice === 'first') firstSlotWins++;
    const won = r.candidates.find(c => c.key === r.winner)!, lost = r.candidates.find(c => c.key !== r.winner)!;
    const fw = familyOf(won), fl = familyOf(lost);
    if (fw !== fl) { bump(fw, 'wins'); bump(fl, 'losses'); }
  }
  const families = [...fam.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([family, x]) => ({family, ...x, insufficient: x.wins + x.losses < minGroup}));
  return {protocol: AB_PROTOCOL, total: list.length, decisive, none, firstSlotWins, pairs: new Set(list.map(r => r.pair)).size, families,
    insufficient: decisive < minGroup};
}
