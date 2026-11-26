import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {MusicLibrary, LIBRARY_VERSION, type LibraryStorage, type RecordingObservation} from '../src/library.js';
import {canonicalJson, digestJson, LibraryError} from '../src/library-codec.js';
import {captureRecipeReplay} from '../src/recipe-library.js';
import {compilePhrase, S01_RECIPE} from '../src/phrase-plan.js';
import {PageLibrary, PlaybackHistory, restorePagePreferences, type HistorySnapshot} from '../web/page-library.js';

const pack = JSON.parse(await readFile(new URL('../../fixtures/s01/manifest.json', import.meta.url), 'utf8'));
const recording = pack.assets.find((asset: {source_kind: string}) => asset.source_kind === 'recording')!;
const plan = compilePhrase(pack, {recipe: S01_RECIPE, seed: 17, state: 'explore', allowFixtures: true});
class MemoryStorage implements LibraryStorage {
  raw: string | null = null;
  failures = 0;
  async read() { return this.raw; }
  async compareAndSwap(expected: string | null, next: string) {
    if (this.failures > 0) { this.failures--; return false; }
    if (expected !== this.raw) return false;
    this.raw = next; return true;
  }
}
function setup() {
  const storage = new MemoryStorage(), library = new MusicLibrary(storage), session = new PageLibrary(async () => library);
  const errors: unknown[] = []; let next = 0;
  const observer = new PlaybackHistory(session, error => errors.push(error),
    () => '2026-11-26T15:00:00.000Z', () => String(++next));
  return {storage, library, session, observer, errors};
}
function snap(frame: number, state: HistorySnapshot['state'] = 'playing',
  source = {id: recording.id, revision: recording.revision}, generation = 1, start = 10, end = 100): HistorySnapshot {
  return {state, currentFrame: frame, engineGeneration: generation,
    contextState: state === 'paused' ? 'suspended' : 'running', handoff: null,
    voices: state === 'idle' || state === 'closed' ? [] :
      [{source, start: {frame: start, engineGeneration: generation}, endFrame: end}]};
}
test('v1 library is read without mutation and upgrades only on a requested successful write', async () => {
  const {storage, library} = setup();
  const replay = await captureRecipeReplay(pack, {recipe: S01_RECIPE, seed: 17, state: 'explore', allowFixtures: true});
  const registered = await library.registerPack(pack, 0);
  await library.saveVibe({id: 'old-vibe', label: 'Existing pattern', replay}, registered.revision);
  const prior = JSON.parse(storage.raw!);
  prior.schema_version = 'em.music-library.v1';
  storage.raw = canonicalJson(prior);
  const original = storage.raw, restored = await library.restore('old-vibe');
  assert.equal(storage.raw, original);
  assert.equal(restored.transport, 'stopped');
  assert.deepEqual(restored.vibe.replay, replay);
  const updated = await library.setPreferences({volume: 0.2, muted: true}, prior.revision);
  assert.equal(updated.schema_version, LIBRARY_VERSION);
  assert.equal(JSON.parse(storage.raw!).schema_version, 'em.music-library.v2');
  assert.deepEqual(updated.vibes, prior.vibes);
  assert.deepEqual(updated.catalogue, prior.catalogue);
});

test('recording history validates the exact catalogue and media identity before a write', async () => {
  const {library, storage} = setup(), registered = await library.registerPack(pack, 0);
  const event: RecordingObservation = {id: 'recording-start', playback_id: 'recording-play',
    observed_at: '2026-11-26T15:00:00.000Z', kind: 'started', engine_generation: 1, at_frame: 10,
    recording: {pack: {id: pack.id, revision: pack.revision}, pack_sha256: await digestJson(pack),
      asset: {id: recording.id, revision: recording.revision}, asset_sha256: recording.file.sha256}};
  await library.recordObservation(event, registered.revision);
  const before = storage.raw, current = await library.read();
  assert.equal((await library.recordObservation(event, 0)).revision, current.revision);
  await assert.rejects(library.recordObservation({...event, id: 'bad-media',
    recording: {...event.recording, asset_sha256: '0'.repeat(64)}}, current.revision), /media hash/);
  assert.equal(storage.raw, before);
  const falseLegacy = {...current, schema_version: 'em.music-library.v1'};
  storage.raw = canonicalJson(falseLegacy);
  await assert.rejects(library.read(), /v1 history/);
  assert.equal(storage.raw, canonicalJson(falseLegacy));
});

test('scheduled, loading, suspended and already-ended unseen sources never become starts', async () => {
  const {observer, library} = setup();
  observer.observe(pack, snap(0, 'scheduled'));
  observer.observe(pack, snap(15, 'loading'));
  observer.observe(pack, {...snap(20), contextState: 'suspended'});
  observer.observe(pack, snap(120, 'ended'));
  observer.finish(); await observer.flush();
  assert.equal((await library.read()).history.length, 0);
});

test('recording start, pause/resume, repeated snapshots and natural end produce exactly two observations', async () => {
  const {observer, library, errors} = setup();
  observer.observe(pack, snap(0, 'scheduled'));
  observer.observe(pack, snap(12));
  observer.observe(pack, snap(12));
  observer.observe(pack, snap(30, 'paused'));
  observer.observe(pack, snap(30));
  observer.observe(pack, snap(120, 'ended'));
  observer.observe(pack, snap(120, 'ended'));
  await observer.flush();
  const history = (await library.read()).history;
  assert.deepEqual(history.map(event => event.kind), ['started', 'ended']);
  assert.equal(history[0]!.playback_id, history[1]!.playback_id);
  assert.ok('recording' in history[0]!);
  assert.equal(errors.length, 0);
});

test('recipe history pins the actual plan, not the subsequently selected seed', async () => {
  const {observer, library} = setup();
  observer.observe(pack, snap(11, 'playing', plan.recipe), [plan]);
  observer.observe(pack, snap(30, 'idle'), []);
  await observer.flush();
  const history = (await library.read()).history;
  assert.deepEqual(history.map(event => event.kind), ['started', 'stopped']);
  for (const event of history) {
    assert.ok('replay' in event);
    assert.equal(event.replay.seed, 17);
    assert.deepEqual(event.replay.recipe, S01_RECIPE);
  }
});

test('cancelled future sources are absent; restart closes the old generation without phantom replay', async () => {
  const {observer, library} = setup();
  observer.observe(pack, snap(11));
  const future = {...snap(11), voices: [...snap(11).voices, ...snap(11, 'playing', plan.recipe, 1, 50, 120).voices]};
  observer.observe(pack, future, [plan]);
  observer.observe(pack, snap(20));
  observer.observe(pack, snap(0, 'scheduled', {id: recording.id, revision: recording.revision}, 2));
  observer.observe(pack, snap(12, 'playing', {id: recording.id, revision: recording.revision}, 2));
  observer.finish(); await observer.flush();
  const history = (await library.read()).history;
  assert.deepEqual(history.map(event => [event.kind, event.engine_generation]),
    [['started', 1], ['stopped', 1], ['started', 2], ['stopped', 2]]);
  assert.notEqual(history[0]!.playback_id, history[2]!.playback_id);
});

test('observation persistence retries bounded CAS races and never controls transport on storage failure', async () => {
  const {observer, library, storage, errors} = setup();
  storage.failures = 2;
  observer.observe(pack, snap(12));
  await observer.flush();
  assert.equal((await library.read()).history.length, 1);
  assert.equal(errors.length, 0);
  storage.failures = 4;
  observer.observe(pack, snap(20, 'idle'));
  await observer.flush();
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof LibraryError);
  assert.equal((await library.read()).history.length, 1);
});

test('two page sessions preserve unrelated saved patterns while recording history', async () => {
  const {observer, library, session} = setup();
  await session.save(pack, plan);
  observer.observe(pack, snap(12));
  const second = new PageLibrary(async () => library);
  await second.preferences({volume: 0.1, muted: true});
  observer.observe(pack, snap(120, 'ended')); await observer.flush();
  const result = await library.read();
  assert.equal(result.vibes.length, 1);
  assert.deepEqual(result.preferences, {volume: 0.1, muted: true});
  assert.deepEqual(result.history.map(event => event.kind), ['started', 'ended']);
});

test('late preference read does not override a newer user gesture or create first-run preferences', async () => {
  const {session, library} = setup(); let applied = 0, untouched = true;
  await restorePagePreferences(session, () => untouched, () => { applied++; }, error => { throw error; });
  assert.equal(applied, 0);
  await session.preferences({volume: 0.3, muted: true});
  const read = library.read.bind(library); let release!: () => void;
  library.read = async () => { await new Promise<void>(resolve => { release = resolve; }); return read(); };
  const pending = restorePagePreferences(session, () => untouched, () => { applied++; }, error => { throw error; });
  await Promise.resolve(); await Promise.resolve();
  untouched = false; release(); await pending;
  assert.equal(applied, 0);
});
