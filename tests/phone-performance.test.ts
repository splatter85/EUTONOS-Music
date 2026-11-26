/**
 * S22 increment 4: the phone's read-only performance line (web/phone-performance.ts) and how the Studio set page handles the
 * phone's single fx-off command. Pure/source checks only: no real phone and no listening.
 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import type {AudibleDeckTransport, FxMove, PerformanceSnapshot, PreparedMove, RackSnapshot} from '../src/player.js';
import {phonePerformance} from '../web/phone-performance.js';
import {STATUS_TEXT_LIMIT} from '../web/phone-protocol.js';

const rack = (extra: Partial<RackSnapshot> = {}): RackSnapshot => ({status: 'active', limiter: 'active', disabledReason: null, fxOff: false, ceilingDbtp: -1,
  latencyFrames: 72, owners: {echo: 'dj', reverb: 'dj', riser: 'dj', impact: 'dj'}, busyUntil: {}, prepared: [], audible: [], ...extra});
const perf = (extra: Partial<PerformanceSnapshot> = {}): PerformanceSnapshot => ({requested: null, prepared: [], audible: [], rack: rack(), ...extra});
const fx = (kind: FxMove['kind'], side: 'a' | 'b', owner: 'dj' | 'you'): FxMove => ({kind, side, owner, slot: 'echo', atFrame: 1, closeFrame: 2, endFrame: 3,
  bpm: 120, gridSource: 'analysis', quantize: 'bar'});
const deck = (side: 'a' | 'b', loop: AudibleDeckTransport['loop']): AudibleDeckTransport => ({side, assetId: 'x', nativeFrame: 0,
  beat: {bar: 1, beat: 1, phase: 0} as AudibleDeckTransport['beat'], gridSource: 'requested', gridLabel: 'requested grid', gridOffsetFileFrames: 0, gridOffsetMs: 0,
  notReady: null, lastMove: null, loop, liveNudgeMs: 0});

test('the phone performance line keeps limiter, FX off, loop/roll, prepared and audible distinct, bounded and path-free', () => {
  assert.deepEqual(phonePerformance(null), {performance: '', fxOff: false, canFxOff: false});
  const idle = phonePerformance(perf());
  assert.equal(idle.performance, 'Limiter on (-1 dBTP) · FX on · No loop or roll · Nothing prepared');
  assert.deepEqual([idle.fxOff, idle.canFxOff], [false, true]);
  const off = phonePerformance(perf({rack: rack({fxOff: true})}));
  assert.match(off.performance, /FX OFF/);
  assert.deepEqual([off.fxOff, off.canFxOff], [true, false], 'already off: the phone button is not offered again');
  assert.equal(phonePerformance(perf({rack: rack({status: 'loading', limiter: 'loading'})})).canFxOff, false);
  const disabled = phonePerformance(perf({rack: rack({status: 'disabled', limiter: 'disabled', disabledReason: 'C:\\secret\\path failed'})}));
  assert.match(disabled.performance, /Limiter unavailable/);
  assert.ok(!disabled.performance.includes('secret'), 'reasons (which may hold paths) never reach the phone');
  assert.equal(disabled.canFxOff, false);
  const loop = {kind: 'loop' as const, beats: 2, startNative: 0, audibleNative: 0, shadowNative: 0, exitFrame: 0, exitNative: 0, released: false};
  const busy = phonePerformance(perf({
    audible: [deck('a', loop), deck('b', {...loop, kind: 'roll', beats: 0.25})],
    prepared: [{side: 'a', kind: 'jump'} as PreparedMove],
    rack: rack({prepared: [fx('echo-throw', 'b', 'you')], audible: [fx('impact', 'a', 'dj')]}),
  }));
  assert.equal(busy.performance, 'Limiter on (-1 dBTP) · FX on · Active: A loop 2 beats, B roll 1/4 · Prepared: jump A, echo B · Audible: impact A (DJ)');
  const long = phonePerformance(perf({rack: rack({prepared: Array.from({length: 60}, () => fx('reverb-throw', 'a', 'dj'))})}));
  assert.equal(long.performance.length, STATUS_TEXT_LIMIT);
  assert.equal(phonePerformance(perf({rack: null})).canFxOff, false);
});

test('Studio handles the phone fx-off as a one-way manual FX off (never a toggle), and sends the performance line with status', async () => {
  const studio = await readFile(join(process.cwd(), 'web', 'studio.ts'), 'utf8');
  const start = studio.indexOf("case 'fx-off': {"), block = studio.slice(start, studio.indexOf('return \'FX off requested\';', start));
  assert.ok(start > 0, 'Studio handles fx-off');
  assert.match(block, /if \(rack\.fxOff\) return 'FX already off';/);
  assert.match(block, /send\(\{type: 'perform', action: \{kind: 'fx-off'\}\}\)/);
  assert.ok(!block.includes("'fx-on'") && !block.includes('.click()'), 'never presses the FX toggle and never turns FX on');
  assert.match(studio, /\.\.\.phonePerformance\(player\?\.performance\)/);
  // The legacy DJ page refuses it.
  assert.match(await readFile(join(process.cwd(), 'web', 'app.ts'), 'utf8'), /case 'fx-off': return 'ignored: FX off needs the Studio set page/);
  // The phone page sends only fx-off; FX on stays on the PC.
  const phone = await readFile(join(process.cwd(), 'web', 'phone.ts'), 'utf8');
  assert.match(phone, /send\(\{command: 'fx-off'\}\)/);
  assert.ok(!phone.includes("'fx-on'"));
});
