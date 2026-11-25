// S22 increment 2a: the hot cue store. Schema, per-song merge, the PC file (atomic, capped, symlink refusal), the relay route
// and the browser store (newest per song wins; an older pending edit never overwrites a newer PC record). Temp folders only; no audio.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {request, type IncomingHttpHeaders} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import test, {type TestContext} from 'node:test';
import {createPhoneRelay, LIMITS, type EncoderProcess, type PhoneRelay} from '../scripts/phone-relay.js';
import {HotCueFile, HotCueFileError, HOT_CUE_FILE_LIMITS} from '../scripts/hot-cue-file.js';
import {
  HOT_CUES_ENVELOPE, HOT_CUE_LIMITS, gridOffsetLimitFrames, mergeHotCueSongs, parseHotCueSongs, parseHotCuesDoc, parseHotCuesPatch,
  parseSongCues, withCueSlot, withGridOffset, withoutCueSlot, type SongCues,
} from '../web/hot-cues.js';
import {HotCueStore, HOT_CUE_CACHE_KEY, type KeyValueStorage} from '../web/hot-cue-store.js';

const DJ = 'http://127.0.0.1:4173';
const TOKEN = '0123456789abcdef0123456789abcdef';
const sha = (n: number): string => n.toString(16).padStart(64, '0');
const at = (n: number): string => new Date(Date.UTC(2026, 10, 25, 10, 0, n)).toISOString();
const slot = (n: number, frame = 1000, extra: Record<string, unknown> = {}) => ({slot: n, frame, snap: 'beat', gridSource: 'measured', updatedAt: at(1), ...extra});
const song = (n: number, slots: unknown[] = [slot(0)], extra: Record<string, unknown> = {}) => ({slots, gridOffsetFrames: 0, updatedAt: at(n), ...extra});
const edit = (frame: number) => ({frame, snap: 'beat' as const, gridSource: 'measured' as const});

interface HttpResult {status: number | undefined; headers: IncomingHttpHeaders; body: Buffer}
function http(port: number, path: string, options: {method?: string; headers?: Record<string, string>; body?: Buffer | string} = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const outgoing = request({hostname: '127.0.0.1', port, path, method: options.method ?? 'GET', setHost: false,
      headers: {host: `127.0.0.1:${port}`, ...options.headers}}, incoming => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('end', () => { resolve({status: incoming.statusCode, headers: incoming.headers, body: Buffer.concat(chunks)}); });
      incoming.on('error', reject);
    });
    outgoing.on('error', reject);
    outgoing.end(options.body);
  });
}
const djHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({origin: DJ, 'x-relay-token': TOKEN, 'content-type': 'application/json', ...extra});
const json = (result: HttpResult): Record<string, any> => JSON.parse(result.body.toString('utf8')) as Record<string, any>;
const post = (port: number, body: unknown, headers = djHeaders()): Promise<HttpResult> =>
  http(port, '/api/dj/cues', {method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body)});
const get = (port: number): Promise<HttpResult> => http(port, '/api/dj/cues', {headers: djHeaders()});

async function relay(t: TestContext): Promise<{relay: PhoneRelay; port: number; root: string; file: string}> {
  const root = await mkdtemp(join(tmpdir(), 'eutonos cues '));
  await writeFile(join(root, 'package.json'), '{"private":true}');
  const encoder = (): EncoderProcess => { const stdin = new PassThrough(), stdout = new PassThrough(); return {stdin, stdout, kill: () => undefined, on: () => undefined}; };
  const created = createPhoneRelay({root, feedbackRoot: root, token: TOKEN, spawnEncoder: encoder});
  t.after(async () => { await created.close(); await rm(root, {recursive: true, force: true}); });
  created.server.listen(0, '127.0.0.1');
  await once(created.server, 'listening');
  const address = created.server.address();
  assert.ok(address && typeof address !== 'string');
  return {relay: created, port: address.port, root, file: join(root, 'local', 'hot-cues', 'cues.json')};
}
const tmp = async (t: TestContext): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'eutonos cue file '));
  t.after(async () => { await rm(root, {recursive: true, force: true}); });
  return root;
};
const refused = (code: string) => (error: unknown): boolean => error instanceof HotCueFileError && error.code === code;

// ---------- schema ----------
test('schema: strict shape, unknown keys refused, slots 0-7, integer frames, bounded grid offset', () => {
  const ok = parseSongCues(song(5, [slot(3, 44100), slot(0, 10)]));
  assert.deepEqual(ok.slots.map(s => s.slot), [0, 3], 'slots are sorted');
  assert.equal(parseHotCueSongs({[sha(1)]: song(1)})[sha(1)]?.slots.length, 1);
  const bad: unknown[] = [
    song(1, [slot(8)]), song(1, [slot(-1)]), song(1, [slot(0, 1.5)]), song(1, [slot(0, -1)]), song(1, [slot(0, HOT_CUE_LIMITS.maxFrame + 1)]),
    song(1, [slot(0, 1, {snap: 'half'})]), song(1, [slot(0, 1, {gridSource: 'guess'})]), song(1, [slot(0, 1, {updatedAt: 'yesterday'})]),
    song(1, [slot(0, 1, {extra: 1})]), song(1, [slot(0), slot(0, 5)]), song(1, Array.from({length: 9}, (_, i) => slot(i % 8))),
    song(1, [slot(0)], {extra: true}), song(1, [slot(0)], {gridOffsetFrames: HOT_CUE_LIMITS.maxGridOffsetFrames + 1}),
    song(1, [slot(0)], {gridOffsetFrames: -HOT_CUE_LIMITS.maxGridOffsetFrames - 1}), song(1, [slot(0)], {gridOffsetFrames: 0.5}),
    {slots: [], gridOffsetFrames: 0}, {slots: 'no', gridOffsetFrames: 0, updatedAt: at(1)}, null, [], 'text',
  ];
  for (const value of bad) assert.throws(() => parseSongCues(value), Error, JSON.stringify(value));
  assert.equal(parseSongCues(song(1, [], {gridOffsetFrames: HOT_CUE_LIMITS.maxGridOffsetFrames})).gridOffsetFrames, 9600);
  assert.equal(gridOffsetLimitFrames(44100), 2205); assert.equal(gridOffsetLimitFrames(48000), 2400); assert.equal(gridOffsetLimitFrames(384000), 9600);
});

test('schema: keys are the audio SHA-256 only (no analysis version, no other key), and the doc and patch are strict', () => {
  const analysisKey = `${sha(1)}_analysis-v7_120_0`;
  for (const key of [analysisKey, 'ABC', sha(0xabc).toUpperCase(), sha(1).slice(1), '__proto__', 'constructor']) {
    assert.throws(() => parseHotCueSongs(JSON.parse(`{${JSON.stringify(key)}:${JSON.stringify(song(1))}}`)), Error, key);
  }
  const doc = {version: HOT_CUES_ENVELOPE, updatedAt: null, rev: 0, songs: {[sha(1)]: song(1)}};
  assert.equal(parseHotCuesDoc(doc).rev, 0);
  assert.throws(() => parseHotCuesDoc({...doc, version: 'em.hot-cues.v2'}));
  assert.throws(() => parseHotCuesDoc({...doc, surprise: 1}));
  assert.throws(() => parseHotCuesDoc({...doc, rev: -1}));
  assert.deepEqual(Object.keys(parseHotCuesPatch({songs: {[sha(2)]: song(2)}})), [sha(2)]);
  assert.deepEqual(Object.keys(parseHotCuesPatch({version: HOT_CUES_ENVELOPE, songs: {}})), []);
  for (const patch of [{songs: {}, rev: 3}, {songs: []}, {}, {version: 'x', songs: {}}, [], null]) assert.throws(() => parseHotCuesPatch(patch), Error, JSON.stringify(patch));
});

test('schema: caps (512 songs, 256 KiB) are enforced', () => {
  const many: Record<string, unknown> = {};
  for (let i = 0; i < HOT_CUE_LIMITS.songs; i++) many[sha(i)] = song(1, []);
  assert.equal(Object.keys(parseHotCueSongs(many)).length, 512);
  many[sha(9999)] = song(1, []);
  assert.throws(() => parseHotCueSongs(many), /at most 512/);
  const full = Array.from({length: 8}, (_, i) => slot(i, HOT_CUE_LIMITS.maxFrame));
  const big: Record<string, unknown> = {};
  for (let i = 0; i < HOT_CUE_LIMITS.songs; i++) big[sha(i)] = song(1, full);
  assert.throws(() => parseHotCuesPatch({songs: big}), /too large/, 'a full 512x8 store exceeds the byte cap');
});

test('cues are keyed by hash only: they survive an analysis version bump', () => {
  // The record has no analysis field; any analysis tag a caller holds is irrelevant to the lookup.
  const songs = parseHotCueSongs({[sha(7)]: song(1, [slot(2, 123456)])});
  for (const analysis of ['analysis-v1', 'analysis-v2']) {
    void analysis;
    assert.equal(songs[sha(7)]?.slots[0]?.frame, 123456);
  }
});

// ---------- merge ----------
test('merge: per song, strictly newer wins, ties keep the existing copy, other songs untouched', () => {
  const base = parseHotCueSongs({[sha(1)]: song(10, [slot(0, 100)]), [sha(2)]: song(10, [slot(0, 200)])});
  const incoming = parseHotCueSongs({[sha(1)]: song(9, [slot(0, 999)]), [sha(2)]: song(11, [slot(0, 300)]), [sha(3)]: song(1, [slot(1, 5)])});
  const {songs, taken} = mergeHotCueSongs(base, incoming);
  assert.deepEqual(taken.sort(), [sha(2), sha(3)].sort());
  assert.equal(songs[sha(1)]?.slots[0]?.frame, 100, 'older write ignored');
  assert.equal(songs[sha(2)]?.slots[0]?.frame, 300);
  assert.equal(mergeHotCueSongs(base, parseHotCueSongs({[sha(1)]: song(10, [slot(0, 7)])})).taken.length, 0, 'tie keeps existing');
});

test('edit helpers: slot set/clear and grid offset restamp strictly later and validate', () => {
  const now = new Date(at(5));
  const a = withCueSlot(undefined, 2, edit(500), now);
  assert.deepEqual([a.slots.length, a.gridOffsetFrames, a.updatedAt], [1, 0, at(5)]);
  const b = withCueSlot(a, 2, edit(600), now);
  assert.equal(b.slots[0]?.frame, 600); assert.ok(Date.parse(b.updatedAt) > Date.parse(a.updatedAt), 'same-millisecond edits still order');
  const c = withGridOffset(b, -120, now); assert.equal(c.gridOffsetFrames, -120); assert.equal(c.slots.length, 1);
  assert.equal(withoutCueSlot(c, 2, now).slots.length, 0);
  assert.throws(() => withCueSlot(undefined, 9, edit(1), now)); assert.throws(() => withCueSlot(undefined, 0, edit(1.5), now));
  assert.throws(() => withGridOffset(undefined, 99999, now));
});

// ---------- PC file ----------
test('file: empty when absent (a read creates nothing), merge per song, atomic write, no temp left, rev counts changes only', async t => {
  const root = await tmp(t), file = new HotCueFile(root);
  const empty = await file.read();
  assert.deepEqual([empty.rev, empty.updatedAt, empty.songs], [0, null, {}]);
  await assert.rejects(stat(join(root, 'local')), /ENOENT/);
  const first = await file.write({songs: {[sha(1)]: song(10, [slot(0, 111)])}}, new Date(at(20)));
  assert.deepEqual([first.rev, first.updatedAt], [1, at(20)]);
  const stale = await file.write({songs: {[sha(1)]: song(9, [slot(0, 222)])}}, new Date(at(21)));
  assert.equal(stale.rev, 1, 'a stale write changes nothing and is not counted'); assert.equal(stale.songs[sha(1)]?.slots[0]?.frame, 111);
  const second = await file.write({songs: {[sha(1)]: song(11, [slot(0, 333)]), [sha(2)]: song(1)}});
  assert.equal(second.rev, 2);
  assert.equal((await new HotCueFile(root).read()).songs[sha(1)]?.slots[0]?.frame, 333, 'a new reader sees it');
  assert.deepEqual(await readdir(join(root, 'local', 'hot-cues')), ['cues.json'], 'no temporary file is left behind');
  await Promise.all([20, 21, 22, 23, 24].map(n => file.write({songs: {[sha(3)]: song(n, [slot(1, n)])}})));
  const last = await file.read();
  assert.equal(last.songs[sha(3)]?.updatedAt, at(24), 'concurrent writes are serialized; the newest wins');
  assert.equal(last.rev, 7);
});

test('file: bad writes change nothing, the caps apply, and a damaged or oversized file is reported then replaceable', async t => {
  const root = await tmp(t), file = new HotCueFile(root);
  await file.write({songs: {[sha(1)]: song(1)}});
  for (const bad of [{songs: {[sha(1)]: song(2, [slot(9)])}}, {songs: {nope: song(2)}}, {songs: {}, extra: 1}, 'text', null, [] as unknown]) {
    await assert.rejects(file.write(bad), refused('invalid'), JSON.stringify(bad));
  }
  assert.equal((await file.read()).rev, 1);
  const many: Record<string, unknown> = {};
  for (let i = 0; i < 513; i++) many[sha(i + 100)] = song(1, []);
  await assert.rejects(file.write({songs: many}), refused('invalid'));
  const path = join(root, 'local', 'hot-cues', 'cues.json');
  await writeFile(path, 'x'.repeat(HOT_CUE_FILE_LIMITS.maxFileBytes + 1));
  await assert.rejects(file.read(), refused('too-large'));
  await writeFile(path, '{"version":"em.hot-cues.v1"');
  await assert.rejects(file.read(), refused('invalid'));
  const repaired = await file.write({songs: {[sha(5)]: song(1)}});
  assert.equal(repaired.rev, 1); assert.deepEqual(Object.keys(repaired.songs), [sha(5)]);
  // Filling to the 512-song cap with 8 slots each is refused as too large, never written.
  const full = Array.from({length: 8}, (_, i) => slot(i, HOT_CUE_LIMITS.maxFrame));
  const bigSongs: Record<string, unknown> = {};
  for (let i = 0; i < 512; i++) bigSongs[sha(i + 1000)] = song(1, full);
  await assert.rejects(file.write({songs: bigSongs}), refused('too-large'));
  assert.deepEqual(Object.keys((await file.read()).songs), [sha(5)]);
});

test('file: a symlinked or junctioned file or folder is never written or read through, and errors name no path', async t => {
  const root = await tmp(t);
  const dir = join(root, 'local', 'hot-cues');
  await mkdir(dir, {recursive: true});
  const target = join(root, 'target.txt');
  await writeFile(target, 'untouched');
  let canLink = true;
  try { await symlink(target, join(dir, 'cues.json'), 'file'); } catch { canLink = false; }
  if (canLink) {
    const file = new HotCueFile(root);
    await assert.rejects(file.write({songs: {[sha(1)]: song(1)}}), (error: unknown) => error instanceof HotCueFileError && error.code === 'unsafe' && !error.message.includes(root));
    await assert.rejects(file.read(), refused('unsafe'));
    assert.equal(await readFile(target, 'utf8'), 'untouched', 'nothing was written through the symlink');
  } else t.diagnostic('file symlinks need privilege here: file-symlink refusal NOT exercised');
  const store = await tmp(t), outside = join(store, 'outside');
  await mkdir(outside); await mkdir(join(store, 'root'));
  let canDirLink = true;
  try { await symlink(outside, join(store, 'root', 'local'), process.platform === 'win32' ? 'junction' : 'dir'); } catch { canDirLink = false; }
  if (canDirLink) {
    await assert.rejects(new HotCueFile(join(store, 'root')).write({songs: {}}), refused('unsafe'));
    await assert.rejects(new HotCueFile(join(store, 'root')).read(), refused('unsafe'));
    await assert.rejects(stat(join(outside, 'hot-cues')), /ENOENT/, 'nothing was created through the folder link');
  } else t.diagnostic('directory links are unavailable here: directory-link refusal NOT exercised');
});

// ---------- relay ----------
test('relay: the DJ origin, the token and the DJ guard apply to /api/dj/cues; only GET and POST', async t => {
  const {port, file} = await relay(t);
  const noToken = {origin: DJ, 'content-type': 'application/json'};
  assert.equal((await http(port, '/api/dj/cues', {headers: noToken})).status, 401);
  assert.equal((await post(port, {songs: {}}, noToken)).status, 401);
  assert.equal((await http(port, '/api/dj/cues?token=' + TOKEN, {headers: noToken})).status, 401, 'no query token');
  assert.equal((await http(port, '/api/dj/cues', {headers: {origin: 'https://pc.tail1.ts.net', 'x-relay-token': TOKEN}})).status, 403);
  assert.equal((await http(port, '/api/dj/cues', {headers: {'x-relay-token': TOKEN, 'x-forwarded-for': '100.1.2.3'}})).status, 403);
  assert.equal((await http(port, '/api/dj/cues', {method: 'DELETE', headers: djHeaders()})).status, 405);
  assert.equal((await http(port, '/api/dj/cues', {method: 'OPTIONS', headers: djHeaders({'access-control-request-method': 'POST'})})).status, 204);
  assert.equal((await http(port, '/api/dj/cues/extra', {headers: djHeaders()})).status, 404, 'only the exact route is allowed');
  assert.equal((await http(port, '/api/cues', {headers: {origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin'}})).status, 404, 'no phone-side route');
  await assert.rejects(stat(file), /ENOENT/, 'refused and read-only requests create nothing');
});

test('relay: GET returns empty, POST merges per song, validates (400), refuses oversize (413) and persists to local/hot-cues', async t => {
  const {port, file, root} = await relay(t);
  const initial = json(await get(port));
  assert.deepEqual([initial.rev, initial.updatedAt, initial.version, initial.songs], [0, null, HOT_CUES_ENVELOPE, {}]);
  const a = await post(port, {songs: {[sha(1)]: song(10, [slot(0, 111)])}});
  assert.equal(a.status, 200); assert.equal(json(a).rev, 1);
  const stale = json(await post(port, {songs: {[sha(1)]: song(9, [slot(0, 999)]), [sha(2)]: song(1)}}));
  assert.equal(stale.songs[sha(1)].slots[0].frame, 111, 'an older song write is ignored by the relay');
  assert.ok(stale.songs[sha(2)], 'a new song in the same write is taken');
  const seen = json(await get(port));
  assert.deepEqual([Object.keys(seen.songs).length, seen.rev], [2, 2]);
  const onDisk = JSON.parse(await readFile(file, 'utf8')) as Record<string, any>;
  assert.equal(onDisk.rev, 2); assert.ok(file.startsWith(join(root, 'local', 'hot-cues')));
  for (const bad of [{songs: {[sha(1)]: song(20, [slot(8)])}}, {songs: {x: song(1)}}, {songs: {}, rev: 1}, {songs: {[sha(1)]: song(20, [slot(0, 1.5)])}}, '[1,2]']) {
    const r = await post(port, bad);
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.equal(json(r).error, 'invalid-cues');
    assert.ok(!r.body.toString('utf8').includes(root), 'no path in the error');
  }
  assert.equal((await post(port, 'not json')).status, 400);
  assert.equal(json(await get(port)).rev, 2, 'refused writes did not count');
  const big = await post(port, JSON.stringify({pad: 'x'.repeat(LIMITS.cuesBytes + 10)}));
  assert.equal(big.status, 413);
  assert.equal(json(await get(port)).rev, 2);
});

// ---------- the browser store ----------
class Memory implements KeyValueStorage {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void { this.data.set(key, value); }
}
const clock = (n: number): (() => Date) => () => new Date(Date.UTC(2026, 10, 25, 10, 0, n));
const origin = (port: number): string => `http://127.0.0.1:${port}`;
const withOrigin = ((input: string, init?: RequestInit) => fetch(input, {...init, headers: {...(init?.headers as Record<string, string>), origin: DJ}})) as typeof fetch;
const mk = (port: number, storage: KeyValueStorage, now: () => Date, fetchImpl: typeof fetch = withOrigin): HotCueStore =>
  new HotCueStore({endpoint: `${origin(port)}/api/dj/cues`, token: TOKEN, storage, fetch: fetchImpl, now});

test('store: with no relay an edit applies at once, persists in the browser and says local; bad values change nothing', async () => {
  const storage = new Memory();
  let changes = 0;
  const store = new HotCueStore({endpoint: null, storage, now: clock(1), onChange: () => { changes++; }});
  assert.equal(store.relayReady, false);
  const outcome = store.setCue(sha(1), 0, edit(4410));
  assert.equal(changes, 1, 'applied synchronously');
  assert.equal(store.get(sha(1))?.slots[0]?.frame, 4410);
  assert.equal(await outcome, 'local');
  assert.equal(new HotCueStore({endpoint: null, storage}).get(sha(1))?.slots[0]?.frame, 4410, 'a reload in the same browser keeps it');
  await assert.rejects(store.setCue(sha(1), 8, edit(1)), Error);
  await assert.rejects(store.setCue(sha(1), 0, edit(-3)), Error);
  await assert.rejects(store.setCue('not-a-hash', 0, edit(1)), Error);
  await assert.rejects(store.setGridOffset(sha(1), 100000), Error);
  assert.equal(store.get(sha(1))?.slots[0]?.frame, 4410, 'a refused edit changes nothing');
  assert.equal(await store.setGridOffset(sha(1), -50), 'local');
  assert.equal(await store.clearCue(sha(1), 0), 'local');
  assert.deepEqual([store.get(sha(1))?.slots.length, store.get(sha(1))?.gridOffsetFrames], [0, -50]);
  assert.ok(storage.getItem(HOT_CUE_CACHE_KEY));
  storage.setItem(HOT_CUE_CACHE_KEY, '{nope');
  assert.deepEqual(new HotCueStore({endpoint: null, storage}).all(), {}, 'a damaged cache starts empty');
  // 512-song cap.
  const small = new HotCueStore({endpoint: null, storage: new Memory(), now: clock(2)});
  for (let i = 0; i < HOT_CUE_LIMITS.songs; i++) await small.setGridOffset(sha(i), 0);
  await assert.rejects(small.setGridOffset(sha(9999), 0), /At most 512/);
});

test('store: saves to the PC file, a reload in a fresh browser profile restores the cues from it', async t => {
  const {port, file} = await relay(t);
  const first = mk(port, new Memory(), clock(10));
  assert.equal(await first.setCue(sha(1), 0, edit(4410)), 'saved');
  assert.equal(await first.setCue(sha(1), 7, {frame: 99000, snap: 'bar', gridSource: 'requested'}), 'saved');
  assert.equal(await first.setGridOffset(sha(1), 120), 'saved');
  assert.ok(first.isSaved);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).songs[sha(1)].slots.length, 2);
  const fresh = mk(port, new Memory(), clock(50));   // a throwaway profile: empty localStorage
  assert.deepEqual(fresh.all(), {});
  await fresh.sync();
  assert.deepEqual(fresh.get(sha(1)), first.get(sha(1)), 'reload restores the cues, snap, grid source and offset');
  assert.ok(fresh.isSaved);
});

test('store: an older pending browser edit never overwrites a newer PC record (per-song regression)', async t => {
  const {port} = await relay(t);
  const studio = mk(port, new Memory(), clock(10));
  await studio.setCue(sha(1), 0, edit(1000));
  await studio.setCue(sha(2), 0, edit(2000));
  // The other browser goes offline holding an OLD edit of song 1 (stamp 20 s) and a NEW song 3.
  let down = true;
  const flakyFetch = ((input: string, init?: RequestInit) => down ? Promise.reject(new Error('offline')) : withOrigin(input, init)) as typeof fetch;
  const stale = mk(port, new Memory(), clock(20), flakyFetch);
  down = false; await stale.sync(); down = true;
  assert.equal(await stale.setCue(sha(1), 0, edit(5555)), 'queued');
  assert.equal(await stale.setCue(sha(3), 1, edit(3000)), 'queued');
  assert.deepEqual(stale.pendingKeys.sort(), [sha(1), sha(3)].sort());
  // Meanwhile the Studio makes a NEWER edit of song 1 (stamp 30 s, newer than the stale browser's 20 s).
  const newer = mk(port, new Memory(), clock(30));
  await newer.sync();
  assert.equal(await newer.setCue(sha(1), 0, edit(7777)), 'saved');
  down = false;
  await stale.sync();
  assert.equal(stale.get(sha(1))?.slots[0]?.frame, 7777, 'the newer PC record was adopted, not overwritten');
  assert.equal(stale.get(sha(3))?.slots[0]?.frame, 3000, 'a different song edited offline was pushed');
  assert.ok(stale.isSaved && !stale.pending, 'the superseded edit is dropped, nothing stays pending');
  const pc = json(await get(port));
  assert.equal(pc.songs[sha(1)].slots[0].frame, 7777, 'the PC file still holds the newer record');
  assert.equal(pc.songs[sha(3)].slots[0].frame, 3000);
  assert.equal(pc.songs[sha(2)].slots[0].frame, 2000, 'untouched songs are untouched');
});

test('store: the relay also refuses a stale push (server-side guard), and the offline queue pushes only what is newer', async t => {
  const {port} = await relay(t);
  const requests: unknown[] = [];
  const spy = ((input: string, init?: RequestInit) => { if (init?.method === 'POST') requests.push(JSON.parse(String(init.body))); return withOrigin(input, init); }) as typeof fetch;
  const a = mk(port, new Memory(), clock(40));
  await a.setCue(sha(1), 0, edit(111));
  // A browser with a stale cache (older stamp, marked pending) goes straight to a POST: the relay ignores it.
  const cache = new Memory();
  cache.setItem(HOT_CUE_CACHE_KEY, JSON.stringify({version: 'em.hot-cues-cache.v1', rev: 0, pending: {[sha(1)]: at(5)},
    songs: {[sha(1)]: song(5, [slot(0, 999)])}}));
  const b = mk(port, cache, clock(41), spy);
  assert.deepEqual(b.pendingKeys, [sha(1)]);
  await b.sync();
  assert.equal(b.get(sha(1))?.slots[0]?.frame, 111, 'adopted the newer PC record');
  assert.equal(requests.length, 0, 'an older pending edit is not pushed at all');
  assert.ok(!b.pending);
  // And a stale POST sent directly is ignored by the relay.
  const direct = json(await post(port, {songs: {[sha(1)]: song(5, [slot(0, 999)])}}));
  assert.equal(direct.songs[sha(1)].slots[0].frame, 111);
  // Offline edits queue and push only when back online.
  let down = true;
  const flaky = mk(port, new Memory(), clock(60), ((input: string, init?: RequestInit) => down ? Promise.reject(new Error('offline')) : spy(input, init)) as typeof fetch);
  assert.equal(await flaky.setGridOffset(sha(4), 10), 'queued');
  assert.ok(flaky.pending && /Cannot reach the relay/.test(flaky.lastProblem));
  assert.equal(flaky.get(sha(4))?.gridOffsetFrames, 10, 'applied locally while offline');
  down = false;
  await flaky.sync();
  assert.ok(flaky.isSaved);
  assert.equal(json(await get(port)).songs[sha(4)].gridOffsetFrames, 10);
  assert.deepEqual(Object.keys((requests.at(-1) as {songs: object}).songs), [sha(4)], 'only the pending song was pushed');
});

test('store: a bad token or a refused write is reported and not marked saved', async t => {
  const {port} = await relay(t);
  const wrong = new HotCueStore({endpoint: `${origin(port)}/api/dj/cues`, token: 'f'.repeat(32), storage: new Memory(), fetch: withOrigin, now: clock(1)});
  assert.equal(await wrong.setCue(sha(1), 0, edit(10)), 'queued');
  assert.ok(!wrong.isSaved && /relay-token-required/.test(wrong.lastProblem), wrong.lastProblem);
  assert.equal(wrong.get(sha(1))?.slots[0]?.frame, 10, 'still applied locally');
  const parsed: SongCues | undefined = wrong.get(sha(1));
  assert.ok(parsed);
});
