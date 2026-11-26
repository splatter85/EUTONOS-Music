/**
 * S22 increment 4: the read-only performance line the Studio set page sends to the phone with its status, and whether the
 * phone's single `fx-off` command would be honoured now. Pure (types only from the player) so Node tests cover it. The
 * phone never learns more than this bounded text and two flags; it cannot trigger jumps, cues, loops, rolls or effects.
 */
import type {PerformanceSnapshot} from '../src/player.js';
import {STATUS_TEXT_LIMIT} from './phone-protocol.js';

export interface PhonePerformance {
  /** Plain words, at most STATUS_TEXT_LIMIT characters. Empty when there is no set player. */
  readonly performance: string;
  readonly fxOff: boolean;
  readonly canFxOff: boolean;
}

const FX_NAMES: Readonly<Record<string, string>> = {'echo-throw': 'echo', 'reverb-throw': 'reverb', riser: 'riser', impact: 'impact'};
const MOVE_NAMES: Readonly<Record<string, string>> = {jump: 'jump', cue: 'cue', loop: 'loop', roll: 'roll', 'live-nudge': 'nudge'};
const deck = (side: string): string => side.toUpperCase();
const rollText = (beats: number): string => beats >= 1 ? `${beats} beat` : `1/${Math.round(1 / beats)}`;

/** Summarises requested-vs-prepared-vs-audible performance state; never includes paths, titles or reasons. */
export function phonePerformance(performance: PerformanceSnapshot | null | undefined): PhonePerformance {
  if (!performance) return {performance: '', fxOff: false, canFxOff: false};
  const rack = performance.rack, parts: string[] = [];
  if (!rack) parts.push('Effects: set page only');
  else if (rack.status === 'loading') parts.push('Limiter loading');
  else if (rack.status === 'disabled') parts.push('Limiter unavailable (dry path, no effects)');
  else parts.push(`Limiter on (${rack.ceilingDbtp} dBTP)`, rack.fxOff ? 'FX OFF' : 'FX on');
  const loops = performance.audible.filter(d => d.loop)
    .map(d => d.loop!.kind === 'roll' ? `${deck(d.side)} roll ${rollText(d.loop!.beats)}` : `${deck(d.side)} loop ${d.loop!.beats} beat${d.loop!.beats === 1 ? '' : 's'}`);
  parts.push(loops.length ? `Active: ${loops.join(', ')}` : 'No loop or roll');
  const prepared = [...performance.prepared.map(m => `${MOVE_NAMES[m.kind] ?? m.kind} ${deck(m.side)}`),
    ...(rack?.prepared ?? []).map(m => `${FX_NAMES[m.kind] ?? m.kind} ${deck(m.side)}${m.owner === 'dj' ? ' (DJ)' : ''}`)];
  const audible = (rack?.audible ?? []).map(m => `${FX_NAMES[m.kind] ?? m.kind} ${deck(m.side)}${m.owner === 'dj' ? ' (DJ)' : ''}`);
  parts.push(prepared.length ? `Prepared: ${prepared.join(', ')}` : 'Nothing prepared');
  if (audible.length) parts.push(`Audible: ${audible.join(', ')}`);
  let text = parts.join(' · ');
  if (text.length > STATUS_TEXT_LIMIT) text = `${text.slice(0, STATUS_TEXT_LIMIT - 1)}…`;
  const fxOff = rack?.fxOff ?? false;
  return {performance: text, fxOff, canFxOff: rack?.status === 'active' && !fxOff};
}
