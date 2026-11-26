/**
 * EMF-S24: the autonomous performer (web/autonomous-performer.ts) against a fake rack and teaser executor behind the real S22
 * intent gate, plus the booth setting. Pure decisions only: no audio is rendered and nothing here proves listening. The
 * player's teaser path is covered in tests/teaser.test.ts.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {AutonomousPerformer, PERFORMER_DEFAULTS, performerPlan, performerPolicy, performerStatus, replayPerformerRecord,
  type PerformerInput, type PerformerPlan, type PerformerPort} from '../web/autonomous-performer.js';
import {DEFAULT_SETTINGS_ID, defaultDjSettings, describeSnapshot, isSettingsStamp, mergeDjSettings, parseDjSettings, resolveDjSettings,
  settingsStamp, summarizeSnapshot} from '../web/dj-settings.js';
import {DEFAULT_INTENT_POLICY, INTENT_CAPS, type IntentAction, type IntentContext, type IntentExecution, type IntentGate,
  type TeaserAction} from '../web/perform-intents.js';

const RATE = 48000, BAR = 240 / 128;
const PLAN = (from: string, to: string | null = 'next'): PerformerPlan => ({fromAssetId: from, toAssetId: to, phraseEnds: [15], drops: [30],
  teaserWindows: [{startSeconds: 45, endSeconds: 60}], teaserSource: to ? {startSeconds: 7.5} : null});

/** A fake DJ: real gate decisions, a rack that prepares on the requested bar and a teaser executor; records every call. */
function fakeDj() {
  let frame = 0, fxOff = false, hold = false, handover: NonNullable<IntentContext['handover']> = 'none';
  let barFrame = 0;
  const calls: (IntentAction | TeaserAction)[] = [], cancels: string[] = [];
  const ctx = (): IntentContext => ({frame, sampleRate: RATE, hold, fxOff, owners: {echo: 'dj', reverb: 'dj', riser: 'dj', impact: 'dj'},
    grids: {a: 'analysis', b: null}, handover, moves: {a: 'none', b: 'none'}});
  const rack = (action: IntentAction): IntentExecution => {
    calls.push(action);
    const slot = action.kind === 'echo-throw' ? 'echo' : action.kind === 'reverb-throw' ? 'reverb' : action.kind === 'riser' ? 'riser' : 'impact';
    // Every bar-quantized effect starts on the reported next bar; a riser starts there and ends `bars` bars later.
    const at = barFrame;
    return {status: 'prepared', reason: `${slot} prepared`, fx: {slot, atFrame: at, closeFrame: at + 100, endFrame: at + RATE}};
  };
  const teaser = (action: TeaserAction): IntentExecution => {
    calls.push(action);
    const length = Math.round(action.beats * BAR / 4 * RATE);
    return {status: 'prepared', reason: 'teaser prepared', teaser: {side: action.side, atFrame: barFrame, exitFrame: barFrame + length,
      endFrame: barFrame + length + 480, startNative: barFrame, shadowNative: barFrame + length}};
  };
  const port: PerformerPort = {
    engineIntent: (gate: IntentGate, intent) => gate.request(intent, ctx(), rack, teaser),
    cancelEngineIntent: (gate: IntentGate, id) => gate.cancel(id, ctx(), slot => { cancels.push(slot); return {status: 'cancelled', reason: 'withdrawn'}; },
      side => { cancels.push(`teaser-${side}`); return {status: 'cancelled', reason: 'teaser withdrawn'}; }),
  };
  return {calls, cancels, port, set: (o: {frame?: number; barFrame?: number; fxOff?: boolean; hold?: boolean; handover?: NonNullable<IntentContext['handover']>}) => {
    if (o.frame !== undefined) frame = o.frame; if (o.barFrame !== undefined) barFrame = o.barFrame;
    if (o.fxOff !== undefined) fxOff = o.fxOff; if (o.hold !== undefined) hold = o.hold; if (o.handover !== undefined) handover = o.handover;
  }};
}

/** Plays one song bar by bar: one tick per bar, 200 ms before the bar the adapter reports as next. */
function playSong(performer: AutonomousPerformer, dj: ReturnType<typeof fakeDj>, song: {id: string; startFrame: number; bars: number; plan: PerformerPlan | null},
  extra: Partial<PerformerInput> = {}) {
  const made = [];
  for (let bar = 1; bar < song.bars; bar++) {
    const nextBarFrame = song.startFrame + Math.round(bar * BAR * RATE), frame = nextBarFrame - Math.round(0.2 * RATE);
    dj.set({frame, barFrame: nextBarFrame});
    made.push(...performer.tick({frame, enabled: true, auto: true, hold: false, fxOff: false, manual: false, handover: 'none',
      deck: {side: 'a', assetId: song.id, nextBarFrame, nextBarSeconds: bar * BAR, barSeconds: BAR, songSeconds: song.bars * BAR, measured: true},
      plan: song.plan, ...extra}, dj.port));
  }
  return made;
}

test('off by default: the booth setting defaults off, and with it off the performer never calls the DJ', () => {
  assert.equal(defaultDjSettings().autonomousPerformance.mode, 'dj');
  assert.equal(resolveDjSettings(defaultDjSettings()).autonomousPerformance, false, 'DJ decides = off');
  const dj = fakeDj(), performer = new AutonomousPerformer();
  const made = playSong(performer, dj, {id: 'a', startFrame: 0, bars: 64, plan: PLAN('a')}, {enabled: false});
  assert.deepEqual(made, []);
  assert.deepEqual(dj.calls, []);
  assert.deepEqual(performer.record().intents.entries, [], 'the gate was never asked');
  // Auto off too: no calls.
  playSong(performer, dj, {id: 'a', startFrame: 0, bars: 64, plan: PLAN('a')}, {auto: false});
  assert.deepEqual(dj.calls, []);
  assert.match(performerStatus(null, false, true), /off/);
});

test('placement: each gesture lands on the right bar from fixture structure data', () => {
  const at = (kinds: Partial<Record<'echo' | 'reverb' | 'riser' | 'impact' | 'teaser', boolean>>) => {
    const dj = fakeDj(), performer = new AutonomousPerformer({seed: 3, kinds: {echo: false, reverb: false, riser: false, impact: false, teaser: false, ...kinds}});
    const made = playSong(performer, dj, {id: 'a', startFrame: 0, bars: 64, plan: PLAN('a')});
    return {made, dj, performer};
  };
  // Echo/reverb: the last bar of the section ending at 15 s (bar 7 starts at 13.125 s).
  const phrase = at({echo: true, reverb: true});
  assert.equal(phrase.made.length, 1);
  assert.equal(phrase.made[0]!.why, 'phrase-end');
  assert.equal(phrase.made[0]!.atFrame, Math.round(7 * BAR * RATE));
  assert.ok(['sweeten-echo', 'sweeten-reverb'].includes(phrase.made[0]!.kind!));
  // Riser: requested 4 bars before the drop at 30 s (bar 16), so it resolves on the drop's first downbeat.
  const riser = at({riser: true});
  assert.equal(riser.made[0]!.why, 'drop-riser');
  assert.equal(riser.made[0]!.atFrame, Math.round(12 * BAR * RATE));
  assert.equal(riser.made[0]!.atFrame! + Math.round(4 * BAR * RATE), Math.round(16 * BAR * RATE), 'resolves on the drop downbeat');
  assert.deepEqual(riser.dj.calls[0], {kind: 'riser', side: 'a', bars: 4});
  // Impact: on the drop's first downbeat (bar 16 = 30 s).
  const impact = at({impact: true});
  assert.equal(impact.made[0]!.why, 'drop-impact');
  assert.equal(impact.made[0]!.atFrame, Math.round(16 * BAR * RATE));
  assert.deepEqual(impact.dj.calls[0], {kind: 'impact', side: 'a', quantize: 'bar'});
  // Teaser: never on the opening song; on song 2, at the first bar inside the window [45, 60] s with room for it (bar 24).
  const dj = fakeDj(), performer = new AutonomousPerformer({kinds: {echo: false, reverb: false, riser: false, impact: false}});
  assert.deepEqual(playSong(performer, dj, {id: 'a', startFrame: 0, bars: 64, plan: PLAN('a')}), []);
  const second = playSong(performer, dj, {id: 'b', startFrame: Math.round(64 * BAR * RATE), bars: 64, plan: PLAN('b')});
  assert.equal(second.length, 1);
  assert.equal(second[0]!.why, 'teaser-window');
  assert.equal(second[0]!.atFrame, Math.round(64 * BAR * RATE) + Math.round(24 * BAR * RATE));
  assert.deepEqual(dj.calls[0], {kind: 'teaser', side: 'a', slot: 0, beats: 2, assetId: 'next', startSeconds: 7.5, gainDb: -6});
});

test('performerPlan: phrase ends are section ends (not the song end) plus the best exit; drops are drop section starts', () => {
  const plan = performerPlan({fromAssetId: 'a', toAssetId: 'b', opportunities: {
    sections: {from: [{startSeconds: 0, endSeconds: 15, label: 'intro'}, {startSeconds: 15, endSeconds: 30, label: 'build'},
      {startSeconds: 30, endSeconds: 60, label: 'drop'}, {startSeconds: 60, endSeconds: 90, label: 'outro'}]},
    teaser: {sources: [{startSeconds: 22.5}], windows: [{startSeconds: 15, endSeconds: 30}]},
    sweeten: {exitSeconds: 75}}});
  assert.deepEqual(plan.phraseEnds, [15, 30, 60, 75]);
  assert.deepEqual(plan.drops, [30]);
  assert.deepEqual(plan.teaserSource, {startSeconds: 22.5});
  assert.equal(performerPlan({fromAssetId: 'a', toAssetId: null, opportunities: {sections: {from: []}, teaser: {sources: [{startSeconds: 1}], windows: []},
    sweeten: {exitSeconds: null}}}).teaserSource, null, 'no next song, no teaser');
});

test('caps and spacing: conservative policy, one sweetening per song, one teaser per 4 songs, gestures at least 16 s apart', () => {
  const policy = performerPolicy({echo: true, reverb: true, riser: true, impact: true, teaser: true});
  assert.ok(policy.minGapSeconds >= 2 * DEFAULT_INTENT_POLICY.minGapSeconds && policy.minGapSeconds >= INTENT_CAPS.minGapSecondsFloor);
  assert.ok(policy.sessionMax <= DEFAULT_INTENT_POLICY.sessionMax / 2 && policy.sessionMax < INTENT_CAPS.sessionMaxCeiling);
  for (const max of Object.values(policy.perKindMax)) assert.ok(max <= 1 && max < INTENT_CAPS.perKindMaxCeiling);
  const dj = fakeDj(), performer = new AutonomousPerformer({seed: 9});
  const songBars = 64, all = [];
  for (let s = 0; s < 10; s++) {
    const made = playSong(performer, dj, {id: `song-${s}`, startFrame: Math.round(s * songBars * BAR * RATE), bars: songBars, plan: PLAN(`song-${s}`)});
    const prepared = made.filter(d => d.outcome === 'prepared');
    assert.ok(prepared.filter(d => d.kind !== 'teaser-cue').length <= 1, `song ${s}: at most one sweetening`);
    all.push(...prepared.map(d => ({...d, song: s + 1})));
  }
  const teasers = all.filter(d => d.kind === 'teaser-cue').map(d => d.song);
  // Songs 2 and 6 tease; song 10 would, but by then the set cap (12 gestures) is spent: the gate refuses it over-cap.
  assert.deepEqual(teasers, [2, 6], 'one teaser per 4 songs, never on the opening song');
  assert.equal(all.length, PERFORMER_DEFAULTS.sessionMax, 'the set cap holds');
  assert.ok(performer.decisions().some(d => d.reason === 'over-cap'), 'later requests are refused over-cap');
  const frames = all.map(d => d.atFrame!).sort((x, y) => x - y);
  for (let i = 1; i < frames.length; i++) assert.ok(frames[i]! - frames[i - 1]! >= PERFORMER_DEFAULTS.minGapSeconds * RATE - 2 * BAR * RATE, 'spacing');
  const requests = performer.record().intents.entries.filter(e => e.op === 'request' && e.outcome === 'prepared');
  for (let i = 1; i < requests.length; i++) assert.ok(requests[i]!.frame - requests[i - 1]!.frame >= PERFORMER_DEFAULTS.minGapSeconds * RATE, 'gate minimum gap');
  assert.ok(requests.length <= PERFORMER_DEFAULTS.sessionMax);
});

test('Hold, FX off, setting off and Auto off withdraw everything not yet audible, and request nothing', () => {
  for (const stop of [{hold: true}, {fxOff: true}, {enabled: false}, {auto: false}] as const) {
    const dj = fakeDj(), performer = new AutonomousPerformer({kinds: {echo: false, reverb: false, riser: false}});
    // Prepare an impact on bar 16 (30 s), then stop two bars before it is heard.
    const made = playSong(performer, dj, {id: 'a', startFrame: 0, bars: 17, plan: PLAN('a')});
    assert.equal(made.at(-1)?.outcome, 'prepared');
    const id = made.at(-1)!.entryId;
    const early = Math.round(14 * BAR * RATE);
    dj.set({frame: early, ...('hold' in stop ? {hold: true} : {}), ...('fxOff' in stop ? {fxOff: true} : {})});
    assert.equal(performer.gate.pending(early).length, 1);
    const withdrawn = performer.tick({frame: early, enabled: true, auto: true, hold: false, fxOff: false, manual: false, handover: 'none',
      deck: {side: 'a', assetId: 'a', nextBarFrame: Math.round(15 * BAR * RATE), nextBarSeconds: 15 * BAR, barSeconds: BAR, songSeconds: 64 * BAR, measured: true},
      plan: PLAN('a'), ...stop}, dj.port);
    assert.equal(withdrawn.length, 1, JSON.stringify(stop));
    assert.equal(withdrawn[0]!.op, 'withdraw');
    assert.equal(withdrawn[0]!.target, id);
    assert.equal(withdrawn[0]!.outcome, 'cancelled');
    assert.deepEqual(dj.cancels, ['impact']);
    assert.equal(performer.gate.pending(early).length, 0);
    // Nothing more is requested while stopped.
    const calls = dj.calls.length;
    playSong(performer, dj, {id: 'a', startFrame: 0, bars: 64, plan: PLAN('a')}, stop);
    assert.equal(dj.calls.length, calls);
  }
});

test('manual ownership: a manual lease or deck move means no request; the gate refuses a teaser on a manual deck or during a handover', () => {
  const dj = fakeDj(), performer = new AutonomousPerformer();
  playSong(performer, dj, {id: 'a', startFrame: 0, bars: 64, plan: PLAN('a')}, {manual: true});
  assert.deepEqual(dj.calls, []);
  // The gate itself: teaser refused manual-owned / busy without calling the executor.
  const gate = performer.gate, teaser = {kind: 'teaser-cue', side: 'a', slot: 0, beats: 2, assetId: 'next', startSeconds: 7.5} as const;
  const base: IntentContext = {frame: 10 * RATE, sampleRate: RATE, hold: false, fxOff: false, owners: {echo: 'dj', reverb: 'dj', riser: 'dj', impact: 'dj'},
    grids: {a: 'analysis', b: null}, handover: 'none', moves: {a: 'you', b: 'none'}};
  const never = (): IntentExecution => { throw new Error('must not execute'); };
  assert.equal(gate.request(teaser, base, never, never).reason, 'manual-owned');
  assert.equal(gate.request(teaser, {...base, moves: {a: 'none', b: 'none'}, handover: 'scheduled'}, never, never).reason, 'busy');
  assert.equal(gate.request(teaser, {...base, moves: {a: 'none', b: 'none'}, grids: {a: 'analysis', b: 'analysis'}}, never, never).reason, 'busy');
  assert.equal(gate.request(teaser, {...base, moves: {a: 'none', b: 'none'}, fxOff: true}, never, never).reason, 'fx-off');
  assert.equal(gate.request(teaser, {...base, moves: {a: 'none', b: 'none'}, grids: {a: 'requested', b: null}}, never, never).reason, 'no-measured-grid');
  assert.equal(gate.request({kind: 'teaser-cue', side: 'a', slot: 0}, {...base, moves: {a: 'none', b: 'none'}}, never, never).reason, 'not-wired');
  assert.equal(gate.request(teaser, {...base, moves: {a: 'none', b: 'none'}}, never).reason, 'not-wired', 'no teaser executor');
  // An older context without a handover field is treated as busy (unknown), never as free.
  const {handover: _h, ...old} = base;
  assert.equal(gate.request(teaser, {...old, moves: {a: 'none', b: 'none'}}, never, never).reason, 'busy');
});

test('FX off is respected: no gesture is requested while the rack is off, and a teaser is refused fx-off by the gate', () => {
  const dj = fakeDj(), performer = new AutonomousPerformer();
  dj.set({fxOff: true});
  const made = [...playSong(performer, dj, {id: 'a', startFrame: 0, bars: 64, plan: PLAN('a')}, {fxOff: true}),
    ...playSong(performer, dj, {id: 'b', startFrame: Math.round(64 * BAR * RATE), bars: 64, plan: PLAN('b')}, {fxOff: true})];
  assert.deepEqual(made, []);
  assert.deepEqual(dj.calls, []);
});

test('seeded and replayable: the same seed and inputs give the same record, and replay reproduces it exactly', () => {
  const run = (seed: number) => {
    const dj = fakeDj(), performer = new AutonomousPerformer({seed});
    for (let s = 0; s < 6; s++) playSong(performer, dj, {id: `song-${s}`, startFrame: Math.round(s * 64 * BAR * RATE), bars: 64, plan: PLAN(`song-${s}`)});
    // A Hold that withdraws a pending gesture is part of the record too.
    return performer.record();
  };
  const one = run(5), two = run(5);
  assert.deepEqual(one, two);
  assert.ok(one.decisions.length > 0 && one.intents.entries.length > 0);
  assert.equal(one.intents.schemaVersion, 'em.perform-intents.v1');
  assert.deepEqual(replayPerformerRecord(structuredClone(one)), one, 'replay = original');
  // Different seeds can pick echo or reverb differently; the decisions stay within the allowed kinds.
  const kinds = (seed: number) => run(seed).decisions.filter(d => d.why === 'phrase-end').map(d => d.kind).join(',');
  const choices = new Set([1, 2, 3, 4, 5, 6, 7, 8].map(kinds));
  assert.ok(choices.size > 1, 'the seed changes the echo/reverb choice');
  // A record with a tampered input diverges loudly instead of replaying silently.
  const tampered = structuredClone(one);
  (tampered.inputs as PerformerInput[]).splice(0, tampered.inputs.length);
  assert.notDeepEqual(replayPerformerRecord(tampered), one);
  // Withdrawals replay too.
  const dj = fakeDj(), performer = new AutonomousPerformer({kinds: {echo: false, reverb: false, riser: false}});
  playSong(performer, dj, {id: 'a', startFrame: 0, bars: 17, plan: PLAN('a')});
  dj.set({hold: true});
  performer.tick({frame: Math.round(14 * BAR * RATE), enabled: true, auto: true, hold: true, fxOff: false, manual: false, handover: 'none', deck: null, plan: null}, dj.port);
  const held = performer.record();
  assert.equal(held.decisions.at(-1)?.op, 'withdraw');
  assert.deepEqual(replayPerformerRecord(held), held);
});

test('booth setting: additive schema, pinned only when manual, round trip and stamping keep earlier ids stable', () => {
  const base = defaultDjSettings();
  assert.equal(settingsStamp(base).id, DEFAULT_SETTINGS_ID, 'default id unchanged by the new key');
  assert.equal(settingsStamp(base).snapshot.autonomousPerformance, undefined, 'DJ decides is left out of the snapshot');
  const on = mergeDjSettings(base, {autonomousPerformance: {mode: 'manual', value: 'on'}});
  assert.equal(resolveDjSettings(on).autonomousPerformance, true);
  assert.deepEqual(parseDjSettings(JSON.parse(JSON.stringify(on))), on, 'JSON round trip');
  const stamp = settingsStamp(on);
  assert.deepEqual(stamp.snapshot.autonomousPerformance, {mode: 'manual', value: 'on'});
  assert.notEqual(stamp.id, DEFAULT_SETTINGS_ID);
  assert.ok(isSettingsStamp(JSON.parse(JSON.stringify(stamp))));
  assert.ok(isSettingsStamp(settingsStamp(base)));
  assert.ok(!isSettingsStamp({...stamp, snapshot: {...stamp.snapshot, autonomousPerformance: {mode: 'dj'}}}), 'DJ decides is expressed by omission');
  assert.ok(describeSnapshot(stamp.snapshot).some(line => /utonomous/.test(line)));
  assert.match(summarizeSnapshot(stamp.snapshot), /perform/);
  const off = mergeDjSettings(base, {autonomousPerformance: {mode: 'manual', value: 'off'}});
  assert.equal(resolveDjSettings(off).autonomousPerformance, false);
  assert.throws(() => mergeDjSettings(base, {autonomousPerformance: {mode: 'manual', value: 'yes'}}));
  // Settings files written before S24 (no key) still parse, with the performer off.
  const {autonomousPerformance: _a, ...older} = JSON.parse(JSON.stringify(base));
  assert.equal(resolveDjSettings(parseDjSettings(older)).autonomousPerformance, false);
});
