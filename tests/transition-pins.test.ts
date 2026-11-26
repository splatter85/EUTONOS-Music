// EMF-S23 transition editor: the pin schema and per-pair merge, the PC file (atomic, capped, link refusal), the relay route
// and the browser store (newest per pair wins, unpin travels as a tombstone). Temp folders only; no audio.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import test, {type TestContext} from 'node:test';
import {createPhoneRelay, LIMITS, type EncoderProcess} from '../scripts/phone-relay.js';
import {TransitionPinFile, TransitionPinFileError} from '../scripts/transition-pins-file.js';
import {
  activePin, mergeTransitionPins, parseTransitionPinsDoc, parseTransitionPinsPatch, PIN_LIMITS, pinFromCandidate, pinPairKey,
  TRANSITION_PINS_ENVELOPE, unpinned, type CandidateSpecLike, type TransitionPin,
} from '../web/transition-pins.js';
import {TransitionPinStore, type KeyValueStorage} from '../web/transition-pins-store.js';

const sha = (n: number): string => n.toString(16).padStart(64, '0');
const TOKEN = '0123456789abcdef0123456789abcdef';
const DJ = 'http://127.0.0.1:4173';
const t0 = (n: number): Date => new Date(Date.UTC(2026, 10, 25, 10, 0, n));
const spec = (bar = 40, recipe = 'blend', kind = 'policy'): CandidateSpecLike =>
  ({key: `${recipe}|b${bar}|e3`, recipe, kind, lastRung: false, overlapBars: 16, exit: {bar}, entry: {frame: 96000}});
const pinAt = (n: number, bar = 40): TransitionPin => pinFromCandidate(spec(bar), 48000, t0(n));

test('schema: pair key from two different audio SHA-256; a cut is never pinned; exact fields', () => {
  assert.equal(pinPairKey(sha(1), sha(2)), `${sha(1)}:${sha(2)}`);
  assert.throws(() => pinPairKey(sha(1), sha(1)), /two different/);
  assert.throws(() => pinPairKey('abc', sha(2)), /SHA-256/);
  assert.throws(() => pinFromCandidate(spec(40, 'fallback-cut', 'cut'), 48000, t0(1)), /never pinned/);
  assert.throws(() => parseTransitionPinsPatch({pins: {[pinPairKey(sha(1), sha(2))]: {...pinAt(1), candidate: {...pinAt(1).candidate, recipe: 'fallback-cut'}}}}), /cut is never pinned/);
  assert.throws(() => parseTransitionPinsPatch({pins: {}, extra: 1}), /unknown field/);
  assert.throws(() => parseTransitionPinsPatch({pins: {[`${sha(1)}:${sha(1)}`]: pinAt(1)}}), /SHA-256/);
  assert.throws(() => parseTransitionPinsPatch({pins: {[pinPairKey(sha(1), sha(2))]: {...pinAt(1), note: 'x'}}}), /unknown field/);
  const pin = pinAt(1);
  assert.deepEqual(pin.candidate, {recipe: 'blend', exitBar: 40, entryFrame: 96000, bars: 16, lastRung: false});
  assert.equal(activePin({[pinPairKey(sha(1), sha(2))]: pin}, sha(1), sha(2)), pin);
  assert.equal(activePin({[pinPairKey(sha(1), sha(2))]: pin}, sha(2), sha(1)), null, 'direction matters');
  assert.equal(activePin({[pinPairKey(sha(1), sha(2))]: unpinned(pin, t0(2))}, sha(1), sha(2)), null, 'a tombstone is not active');
});

test('merge: newest per pair wins, stale writes ignored, pair and byte caps refuse the whole write', () => {
  const key = pinPairKey(sha(1), sha(2));
  const a = pinAt(5, 40), older = pinAt(3, 60), newer = pinAt(9, 70);
  let m = mergeTransitionPins({}, {[key]: a});
  assert.deepEqual(m.taken, [key]);
  m = mergeTransitionPins(m.pins, {[key]: older});
  assert.deepEqual(m.taken, []); assert.equal(m.pins[key]!.candidate.exitBar, 40);
  m = mergeTransitionPins(m.pins, {[key]: newer});
  assert.equal(m.pins[key]!.candidate.exitBar, 70);
  const tomb = unpinned(m.pins[key]!, t0(1));
  assert.ok(Date.parse(tomb.updatedAt) > Date.parse(m.pins[key]!.updatedAt), 'an unpin is stamped strictly later');
  const full: Record<string, TransitionPin> = {};
  for (let i = 0; i < PIN_LIMITS.pairs; i++) full[pinPairKey(sha(1000 + i), sha(5000 + i))] = pinAt(1);
  assert.equal(Object.keys(mergeTransitionPins({}, full).pins).length, PIN_LIMITS.pairs);
  assert.throws(() => mergeTransitionPins(full, {[key]: a}), /at most 256|too large/);
  // Worst case: longest recipe and key, largest numbers. The pair cap is reachable before the byte cap.
  const longest = (i: number): TransitionPin => ({candidate: {recipe: `${'a'.repeat(48)}/${'b'.repeat(32)}`, exitBar: PIN_LIMITS.maxBar,
    entryFrame: PIN_LIMITS.maxFrame, bars: PIN_LIMITS.maxBars, lastRung: false}, key: 'k'.repeat(160), sampleRate: 384000, active: false,
  updatedAt: `2026-11-25T10:00:${String(i % 60).padStart(2, '0')}.000Z`});
  const worst: Record<string, TransitionPin> = {};
  for (let i = 0; i < PIN_LIMITS.pairs; i++) worst[pinPairKey(sha(1000 + i), sha(5000 + i))] = longest(i);
  assert.equal(Object.keys(parseTransitionPinsPatch({pins: worst})).length, PIN_LIMITS.pairs, 'the worst-case full store fits the byte cap');
});

const tmp = async (t: TestContext): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'eutonos pins '));
  t.after(async () => { await rm(root, {recursive: true, force: true}); });
  return root;
};
test('file: round trip, rev counts only changes, invalid refused, links refused without naming paths', async t => {
  const root = await tmp(t);
  const file = new TransitionPinFile(root);
  const empty = await file.read();
  assert.deepEqual([empty.rev, empty.updatedAt, empty.pins], [0, null, {}]);
  const key = pinPairKey(sha(1), sha(2));
  const doc = await file.write({pins: {[key]: pinAt(5)}}, t0(6));
  assert.equal(doc.rev, 1);
  assert.deepEqual(await file.read(), doc);
  assert.equal((await file.write({pins: {[key]: pinAt(4)}}, t0(7))).rev, 1, 'an older pin changes nothing');
  assert.equal((await file.write({version: TRANSITION_PINS_ENVELOPE, pins: {[key]: unpinned(pinAt(5), t0(8))}}, t0(8))).rev, 2);
  const onDisk = parseTransitionPinsDoc(JSON.parse(await readFile(join(root, 'local', 'transition-pins', 'pins.json'), 'utf8')));
  assert.equal(onDisk.pins[key]!.active, false);
  await assert.rejects(file.write({pins: {x: pinAt(1)}}), (e: unknown) => e instanceof TransitionPinFileError && e.code === 'invalid');
  // A damaged file is replaced by a valid write.
  await writeFile(join(root, 'local', 'transition-pins', 'pins.json'), '{broken');
  await assert.rejects(file.read(), (e: unknown) => e instanceof TransitionPinFileError && e.code === 'invalid');
  assert.equal((await file.write({pins: {[key]: pinAt(20)}}, t0(21))).rev, 1);
  // Links.
  const linked = await tmp(t);
  const dir = join(linked, 'local', 'transition-pins');
  await mkdir(dir, {recursive: true});
  const target = join(linked, 'target.txt');
  await writeFile(target, 'untouched');
  let canLink = true;
  try { await symlink(target, join(dir, 'pins.json'), 'file'); } catch { canLink = false; }
  if (canLink) {
    await assert.rejects(new TransitionPinFile(linked).write({pins: {[key]: pinAt(1)}}), (e: unknown) => e instanceof TransitionPinFileError && e.code === 'unsafe' && !e.message.includes(linked));
    assert.equal(await readFile(target, 'utf8'), 'untouched');
  } else t.diagnostic('file symlinks need privilege here: file-symlink refusal NOT exercised');
  const store = await tmp(t), outside = join(store, 'outside');
  await mkdir(outside); await mkdir(join(store, 'root'));
  let canDirLink = true;
  try { await symlink(outside, join(store, 'root', 'local'), process.platform === 'win32' ? 'junction' : 'dir'); } catch { canDirLink = false; }
  if (canDirLink) {
    await assert.rejects(new TransitionPinFile(join(store, 'root')).write({pins: {}}), (e: unknown) => e instanceof TransitionPinFileError && e.code === 'unsafe');
    await assert.rejects(stat(join(outside, 'transition-pins')), /ENOENT/);
  } else t.diagnostic('directory links are unavailable here: directory-link refusal NOT exercised');
});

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

test('relay /api/dj/pins: DJ origin and token; GET/POST only; 400 and 413 refuse without changes; no phone route', async t => {
  const {port, root} = await relay(t);
  const key = pinPairKey(sha(1), sha(2));
  assert.equal((await http(port, '/api/dj/pins', {headers: {origin: DJ}})).status, 401);
  assert.equal((await http(port, '/api/dj/pins?token=' + TOKEN, {headers: {origin: DJ}})).status, 401, 'no query token');
  assert.equal((await http(port, '/api/dj/pins', {headers: {origin: 'https://pc.tail1.ts.net', 'x-relay-token': TOKEN}})).status, 403);
  assert.equal((await http(port, '/api/dj/pins', {method: 'DELETE', headers: djHeaders})).status, 405);
  assert.equal((await http(port, '/api/dj/pins/extra', {headers: djHeaders})).status, 404);
  assert.equal((await http(port, '/api/pins', {headers: {origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin'}})).status, 404, 'no phone-side route');
  const empty = JSON.parse((await http(port, '/api/dj/pins', {headers: djHeaders})).body) as Record<string, any>;
  assert.deepEqual([empty.version, empty.rev, empty.pins], [TRANSITION_PINS_ENVELOPE, 0, {}]);
  await assert.rejects(stat(join(root, 'local', 'transition-pins', 'pins.json')), /ENOENT/, 'a read creates nothing');
  const ok = await http(port, '/api/dj/pins', {method: 'POST', headers: djHeaders, body: JSON.stringify({pins: {[key]: pinAt(5)}})});
  assert.equal(ok.status, 200); assert.equal(JSON.parse(ok.body).rev, 1);
  const bad = await http(port, '/api/dj/pins', {method: 'POST', headers: djHeaders, body: JSON.stringify({pins: {[key]: {...pinAt(6), candidate: {...pinAt(6).candidate, recipe: 'fallback-cut'}}}})});
  assert.equal(bad.status, 400); assert.equal(JSON.parse(bad.body).error, 'invalid-pins'); assert.ok(!bad.body.includes(root));
  assert.equal((await http(port, '/api/dj/pins', {method: 'POST', headers: djHeaders, body: 'nope'})).status, 400);
  assert.equal((await http(port, '/api/dj/pins', {method: 'POST', headers: djHeaders, body: JSON.stringify({pad: 'x'.repeat(LIMITS.pinsBytes + 10)})})).status, 413);
  assert.equal(JSON.parse((await http(port, '/api/dj/pins', {headers: djHeaders})).body).rev, 1, 'refused writes did not count');
});

class Memory implements KeyValueStorage {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void { this.data.set(key, value); }
}
const withOrigin = ((input: string, init?: RequestInit) => fetch(input, {...init, headers: {...(init?.headers as Record<string, string>), origin: DJ}})) as typeof fetch;

test('store: pin saves to the PC, a fresh profile restores it, unpin travels as a tombstone; offline edits push later', async t => {
  const {port} = await relay(t);
  const endpoint = `http://127.0.0.1:${port}/api/dj/pins`;
  let changes = 0;
  const first = new TransitionPinStore({endpoint, token: TOKEN, storage: new Memory(), fetch: withOrigin, now: () => t0(10), onChange: () => { changes++; }});
  assert.equal(first.lookup(sha(1), sha(2)), null);
  assert.equal(await first.pin(sha(1), sha(2), spec(48), 44100), 'saved');
  assert.ok(changes > 0);
  assert.equal(first.lookup(sha(1), sha(2))!.candidate.exitBar, 48);
  assert.equal(first.activeCount, 1);
  const fresh = new TransitionPinStore({endpoint, token: TOKEN, storage: new Memory(), fetch: withOrigin, now: () => t0(20)});
  await fresh.sync();
  assert.deepEqual(fresh.get(sha(1), sha(2)), first.get(sha(1), sha(2)));
  assert.equal(await fresh.unpin(sha(1), sha(2)), 'saved');
  await first.sync();
  assert.equal(first.lookup(sha(1), sha(2)), null, 'the unpin reached the other profile');
  // Offline: kept locally and pushed on the next sync.
  const memory = new Memory();
  const offline = new TransitionPinStore({endpoint, token: TOKEN, storage: memory, now: () => t0(30), fetch: (() => Promise.reject(new Error('offline'))) as typeof fetch});
  assert.equal(await offline.pin(sha(3), sha(4), spec(12), 48000), 'queued');
  assert.ok(offline.pending);
  const back = new TransitionPinStore({endpoint, token: TOKEN, storage: memory, fetch: withOrigin, now: () => t0(31)});
  assert.ok(back.pending, 'the pending pin survives a reload');
  await back.sync();
  assert.ok(!back.pending);
  await fresh.sync();
  assert.equal(fresh.get(sha(3), sha(4))!.candidate.exitBar, 12);
  // Browser only.
  const local = new TransitionPinStore({endpoint: null, storage: new Memory(), now: () => t0(40)});
  assert.equal(await local.pin(sha(5), sha(6), spec(8), 48000), 'local');
  await assert.rejects(local.pin(sha(5), sha(6), spec(8, 'fallback-cut', 'cut'), 48000), /never pinned/);
});
