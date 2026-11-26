/**
 * S22 increment 4: engine intents (web/perform-intents.ts). Pure decisions against a fake executor; the player and DJ wiring
 * is covered in tests/rack-3b.test.ts. No audio is rendered and nothing here proves listening.
 */
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {checkIntentPolicy, DEFAULT_INTENT_POLICY, INTENT_CAPS, INTENT_KINDS, INTENT_RECORD_VERSION, intentDraw, intentReport, IntentGate,
  parseEngineIntent, replayIntentRecord, resolveIntent, type EngineIntent, type IntentAction, type IntentContext, type IntentExecution,
  type IntentPolicy} from '../web/perform-intents.js';

const RATE = 48000;
const ON: IntentPolicy = {...DEFAULT_INTENT_POLICY, enabled: true};
const ctx = (frame: number, extra: Partial<IntentContext> = {}): IntentContext => ({frame, sampleRate: RATE, hold: false, fxOff: false,
  owners: {echo: 'dj', reverb: 'dj', riser: 'dj', impact: 'dj'}, grids: {a: 'analysis', b: 'dossier'}, ...extra});
/** A fake DJ-owner rack: prepares every action 1 s ahead and records what it was asked. */
function fakeRack() {
  const calls: IntentAction[] = [], cancels: string[] = [];
  const execute = (action: IntentAction): IntentExecution => {
    calls.push(action);
    const slot = action.kind === 'echo-throw' ? 'echo' : action.kind === 'reverb-throw' ? 'reverb' : action.kind === 'riser' ? 'riser' : 'impact';
    const at = (calls.length + 1) * RATE;
    return {status: 'prepared', reason: `${slot} prepared`, fx: {slot, atFrame: at, closeFrame: at + 100, endFrame: at + 1000}};
  };
  const cancel = (slot: string): IntentExecution => { cancels.push(slot); return {status: 'cancelled', reason: `${slot} withdrawn`}; };
  return {calls, cancels, execute, cancel};
}

test('intent shapes are strict: known kinds and values only, unknown keys refused', () => {
  const ok: EngineIntent[] = [{kind: 'sweeten-echo', side: 'a'}, {kind: 'sweeten-echo', side: 'b', beats: 2, delay: 0.5},
    {kind: 'sweeten-reverb', side: 'a', beats: 1}, {kind: 'riser-into-drop', side: 'b', bars: 2}, {kind: 'impact-on-downbeat', side: 'a'},
    {kind: 'teaser-cue', side: 'a', slot: 7}];
  for (const intent of ok) assert.deepEqual(parseEngineIntent(intent), intent);
  const bad: unknown[] = [null, [], {kind: 'sweeten-echo'}, {kind: 'sweeten-echo', side: 'c'}, {kind: 'sweeten-echo', side: 'a', beats: 4},
    {kind: 'sweeten-echo', side: 'a', delay: 1}, {kind: 'sweeten-echo', side: 'a', feedback: 0.9}, {kind: 'riser-into-drop', side: 'a', bars: 8},
    {kind: 'impact-on-downbeat', side: 'a', quantize: 'beat'}, {kind: 'teaser-cue', side: 'a', slot: 8}, {kind: 'teaser-cue', side: 'a'},
    {kind: 'jump', side: 'a', beats: 4}, {kind: 'fx-on'}, {kind: '__proto__', side: 'a'}];
  for (const value of bad) assert.equal(parseEngineIntent(value), null, JSON.stringify(value));
  assert.deepEqual([...INTENT_KINDS], ['sweeten-echo', 'sweeten-reverb', 'riser-into-drop', 'impact-on-downbeat', 'teaser-cue']);
});

test('conservative defaults: the master switch is off, teaser off, and a looser policy is refused rather than clamped', () => {
  assert.equal(DEFAULT_INTENT_POLICY.enabled, false);
  assert.equal(DEFAULT_INTENT_POLICY.kinds['teaser-cue'], false);
  const rack = fakeRack(), gate = new IntentGate();
  const entry = gate.request({kind: 'sweeten-echo', side: 'a'}, ctx(0), rack.execute);
  assert.equal(entry.reason, 'disabled');
  assert.equal(rack.calls.length, 0);
  for (const loose of [{...ON, minGapSeconds: 1}, {...ON, windowSeconds: 5}, {...ON, sessionMax: 999},
    {...ON, perKindMax: {...ON.perKindMax, 'sweeten-echo': 9}}, {...ON, kinds: {...ON.kinds, 'teaser-cue': 'yes'}}] as IntentPolicy[]) {
    assert.throws(() => checkIntentPolicy(loose), /Intent policy refused/);
    assert.throws(() => new IntentGate(loose));
  }
  assert.ok(INTENT_CAPS.perKindMaxCeiling >= Math.max(...Object.values(DEFAULT_INTENT_POLICY.perKindMax)));
  // Resolved actions use bar quantize and the smallest sizes.
  assert.deepEqual(resolveIntent({kind: 'sweeten-reverb', side: 'b'}, 0.9), {kind: 'reverb-throw', side: 'b', beats: 1, quantize: 'bar'});
  assert.deepEqual(resolveIntent({kind: 'riser-into-drop', side: 'a'}, 0.1), {kind: 'riser', side: 'a', bars: 4});
  assert.deepEqual(resolveIntent({kind: 'impact-on-downbeat', side: 'a'}, 0.1), {kind: 'impact', side: 'a', quantize: 'bar'});
  assert.equal(resolveIntent({kind: 'teaser-cue', side: 'a', slot: 0}, 0.1), null);
});

test('Hold suppresses every intent (before the master switch), and the off switch stops new intents at once', () => {
  const rack = fakeRack(), gate = new IntentGate(ON, 3);
  for (const kind of INTENT_KINDS) {
    const intent = (kind === 'teaser-cue' ? {kind, side: 'a', slot: 0} : {kind, side: 'a'}) as EngineIntent;
    assert.equal(gate.request(intent, ctx(0, {hold: true}), rack.execute).reason, 'held', kind);
  }
  assert.equal(new IntentGate(DEFAULT_INTENT_POLICY).request({kind: 'sweeten-echo', side: 'a'}, ctx(0, {hold: true}), rack.execute).reason, 'held');
  assert.equal(rack.calls.length, 0);
  assert.equal(gate.request({kind: 'sweeten-echo', side: 'a'}, ctx(0), rack.execute).outcome, 'prepared');
  gate.setEnabled(false);
  assert.equal(gate.request({kind: 'sweeten-reverb', side: 'a'}, ctx(20 * RATE), rack.execute).reason, 'disabled');
  assert.equal(rack.calls.length, 1);
  // The prepared one stays cancellable with the switch off.
  assert.equal(gate.pending(0).length, 1);
});

test('lease respect, FX off, grid source and the teaser: refusals happen before anything is executed', () => {
  const rack = fakeRack(), gate = new IntentGate({...ON, kinds: {...ON.kinds, 'teaser-cue': true}}, 5);
  const check = (intent: EngineIntent, context: IntentContext, reason: string) => {
    const entry = gate.request(intent, context, rack.execute);
    assert.equal(entry.outcome, 'refused'); assert.equal(entry.reason, reason, entry.detail);
  };
  check({kind: 'sweeten-echo', side: 'a'}, ctx(0, {owners: {echo: 'you', reverb: 'dj', riser: 'dj', impact: 'dj'}}), 'manual-owned');
  check({kind: 'riser-into-drop', side: 'a'}, ctx(0, {owners: {echo: 'dj', reverb: 'dj', riser: 'you', impact: 'dj'}}), 'manual-owned');
  check({kind: 'impact-on-downbeat', side: 'a'}, ctx(0, {fxOff: true}), 'fx-off');
  check({kind: 'sweeten-reverb', side: 'a'}, ctx(0, {grids: {a: 'requested', b: 'analysis'}}), 'no-measured-grid');
  check({kind: 'sweeten-reverb', side: 'b'}, ctx(0, {grids: {a: 'analysis', b: null}}), 'no-measured-grid');
  check({kind: 'teaser-cue', side: 'a', slot: 1}, ctx(0), 'not-wired');
  check({kind: 'nonsense'} as unknown as EngineIntent, ctx(0), 'invalid');
  assert.equal(rack.calls.length, 0);
  // A lease the rack itself reports is mapped too (the rack is the final word).
  const leased = new IntentGate(ON).request({kind: 'impact-on-downbeat', side: 'a'}, ctx(0),
    () => ({status: 'refused', reason: 'manual-owned: The impact slot is leased by a manual action.'}));
  assert.equal(leased.reason, 'manual-owned');
  assert.equal(new IntentGate(ON).request({kind: 'impact-on-downbeat', side: 'a'}, ctx(0), () => ({status: 'refused', reason: 'busy: in use'})).reason, 'busy');
  assert.equal(new IntentGate(ON).request({kind: 'impact-on-downbeat', side: 'a'}, ctx(0), () => { throw new Error('boom'); }).reason, 'rack');
});

test('rate limits: minimum gap, per-kind window and the per-set cap count prepared intents only', () => {
  const rack = fakeRack(), gate = new IntentGate(ON, 9), s = (seconds: number) => Math.round(seconds * RATE);
  assert.equal(gate.request({kind: 'sweeten-echo', side: 'a'}, ctx(s(0)), rack.execute).outcome, 'prepared');
  assert.equal(gate.request({kind: 'sweeten-reverb', side: 'a'}, ctx(s(7.9)), rack.execute).reason, 'rate-cap', 'within 8 s of the last');
  assert.equal(gate.request({kind: 'sweeten-echo', side: 'a'}, ctx(s(8)), rack.execute).outcome, 'prepared');
  assert.equal(gate.request({kind: 'sweeten-echo', side: 'a'}, ctx(s(16)), rack.execute).reason, 'rate-cap', 'third echo inside 60 s');
  assert.equal(gate.request({kind: 'riser-into-drop', side: 'a'}, ctx(s(16)), rack.execute).outcome, 'prepared');
  assert.equal(gate.request({kind: 'riser-into-drop', side: 'b'}, ctx(s(30)), rack.execute).reason, 'rate-cap', 'one riser per minute');
  assert.equal(gate.request({kind: 'sweeten-echo', side: 'a'}, ctx(s(60)), rack.execute).outcome, 'prepared', 'the first echo left the window');
  // Refused requests never consumed budget; per-set cap.
  const small = new IntentGate({...ON, sessionMax: 2}, 1);
  assert.equal(small.request({kind: 'sweeten-echo', side: 'a'}, ctx(s(0)), rack.execute).outcome, 'prepared');
  assert.equal(small.request({kind: 'impact-on-downbeat', side: 'a'}, ctx(s(10)), rack.execute).outcome, 'prepared');
  assert.equal(small.request({kind: 'sweeten-reverb', side: 'a'}, ctx(s(100)), rack.execute).reason, 'over-cap');
});

test('a prepared intent can be withdrawn before it is heard, never after', () => {
  const rack = fakeRack(), gate = new IntentGate(ON, 2);
  const a = gate.request({kind: 'impact-on-downbeat', side: 'a'}, ctx(0), rack.execute);
  assert.equal(a.outcome, 'prepared');
  const cancelled = gate.cancel(a.id, ctx(a.fx!.atFrame - 1000), rack.cancel);
  assert.equal(cancelled.outcome, 'cancelled');
  assert.deepEqual(rack.cancels, ['impact']);
  assert.equal(gate.cancel(a.id, ctx(0), rack.cancel).reason, 'invalid', 'already withdrawn');
  const b = gate.request({kind: 'sweeten-echo', side: 'a'}, ctx(10 * RATE), rack.execute);
  const late = gate.cancel(b.id, ctx(b.fx!.atFrame), rack.cancel);
  assert.equal(late.reason, 'too-late');
  assert.deepEqual(rack.cancels, ['impact'], 'the rack is not asked once the effect has started');
  // The rack's own too-soon guard maps to too-late.
  const c = gate.request({kind: 'sweeten-reverb', side: 'b'}, ctx(20 * RATE), rack.execute);
  assert.equal(gate.cancel(c.id, ctx(c.fx!.atFrame - 10), () => ({status: 'refused', reason: 'too-soon: within one render quantum'})).reason, 'too-late');
});

test('determinism: the same seed and inputs give the same journal, the record replays exactly, and seeds change only defaults', () => {
  const run = (seed: number) => {
    const rack = fakeRack(), gate = new IntentGate(ON, seed);
    const plan: [EngineIntent, number][] = [[{kind: 'sweeten-echo', side: 'a'}, 0], [{kind: 'sweeten-reverb', side: 'b'}, 3], [{kind: 'sweeten-echo', side: 'b'}, 9],
      [{kind: 'riser-into-drop', side: 'a', bars: 2}, 20], [{kind: 'impact-on-downbeat', side: 'a'}, 21], [{kind: 'sweeten-echo', side: 'a'}, 40]];
    for (const [intent, seconds] of plan) gate.request(intent, ctx(seconds * RATE), rack.execute);
    const first = gate.journal().find(e => e.outcome === 'prepared')!;
    gate.cancel(first.id, ctx(first.fx!.atFrame - 500), rack.cancel);
    return gate.record();
  };
  const one = run(42), two = run(42);
  assert.equal(one.schemaVersion, INTENT_RECORD_VERSION);
  assert.deepEqual(one, two);
  assert.deepEqual(replayIntentRecord(JSON.parse(JSON.stringify(one))), one.entries);
  // Unspecified echo delays come from the seeded draw: some seed picks differently, but every outcome stays the same.
  const delays = (record: ReturnType<typeof run>) => record.entries.map(e => e.action?.kind === 'echo-throw' ? e.action.delay : null);
  const other = [1, 2, 3, 4, 5, 6, 7, 8].map(run).find(record => JSON.stringify(delays(record)) !== JSON.stringify(delays(one)));
  assert.ok(other, 'a different seed chose a different default delay');
  assert.deepEqual(other.entries.map(e => [e.outcome, e.reason]), one.entries.map(e => [e.outcome, e.reason]));
  assert.ok(delays(one).every(d => d === null || d === 0.5 || d === 0.75));
  assert.equal(intentDraw(42, 1), intentDraw(42, 1));
  assert.ok(intentDraw(42, 1) >= 0 && intentDraw(42, 1) < 1);
  // The read-only report says what happened and that nothing is automatic.
  const report = intentReport(one);
  assert.match(report[0]!, /Nothing here is scheduled automatically/);
  assert.equal(report.length, one.entries.length + 1);
});

test('no automatic scheduling: the intent module reads no clock and sets no timer, and only the DJ entry and the S24 performer use the gate', async () => {
  const root = process.cwd();
  const source = await readFile(join(root, 'web', 'perform-intents.ts'), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  for (const forbidden of ['setTimeout', 'setInterval', 'requestAnimationFrame', 'Date.now', 'performance.now', 'currentTime', 'Math.random']) {
    assert.ok(!code.includes(forbidden), forbidden);
  }
  // Outside tests, the gate and the DJ entry are referenced only by the DJ (src/dj.ts), the player's teaser executor types
  // (src/player.ts, EMF-S24), the S24 performer (web/autonomous-performer.ts), its offline render check and the module itself.
  const users: string[] = [];
  for (const dir of ['src', 'web', 'scripts']) {
    for (const name of await readdir(join(root, dir))) {
      if (!name.endsWith('.ts') || name === 'perform-intents.ts') continue;
      const text = await readFile(join(root, dir, name), 'utf8');
      if (/IntentGate|engineIntent\(|perform-intents/.test(text)) users.push(`${dir}/${name}`);
    }
  }
  assert.deepEqual(users, ['src/dj.ts', 'src/player.ts', 'web/autonomous-performer.ts', 'scripts/autonomous-browser-check.ts']);
});
