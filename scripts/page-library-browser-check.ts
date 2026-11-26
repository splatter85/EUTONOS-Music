/** S11 actual page integration, on an ephemeral server and a fresh Chromium profile. */
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {chromium, type Browser, type Page} from 'playwright';
import {createDemoServer} from './serve.js';
import type {MusicLibrarySnapshot} from '../src/library.js';
const root = fileURLToPath(new URL('../../', import.meta.url));
const output = new URL('../../artifacts/page-library-browser/', import.meta.url);
await mkdir(output, {recursive: true});
const report = {source: execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim(),
  dirty: !!execFileSync('git', ['status', '--porcelain'], {cwd: root, encoding: 'utf8'}).trim(),
  platform: process.platform, node: process.version, browser: '', checks: [] as string[], error: ''};
const server = createDemoServer(root); let browser: Browser | undefined;
async function stored(page: Page): Promise<MusicLibrarySnapshot> {
  return page.evaluate(async () => {
    const load = (path: string) => import(path);
    const {MusicLibrary} = await load('/dist/src/library.js');
    const {IndexedDbLibraryStorage} = await load('/dist/src/library-indexeddb.js');
    const adapter = await IndexedDbLibraryStorage.open();
    try { return await new MusicLibrary(adapter).read(); } finally { adapter.close(); }
  });
}
async function saved(page: Page, predicate: (s: MusicLibrarySnapshot) => boolean): Promise<MusicLibrarySnapshot> {
  for (let i = 0; i < 100; i++) { const s = await stored(page); if (predicate(s)) return s; await page.waitForTimeout(50); }
  throw new Error('Expected library write was not observed.');
}
try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  browser = await chromium.launch({headless: true}); report.browser = browser.version();
  const context = await browser.newContext({viewport: {width: 1280, height: 900}});
  await context.route('http://127.0.0.1:7870/**', route => route.abort('connectionrefused'));
  await context.addInitScript(() => {
    const Native = window.AudioContext;
    (window as unknown as {audioContexts: number}).audioContexts = 0;
    window.AudioContext = class extends Native {
      constructor(options?: AudioContextOptions) { super(options); (window as unknown as {audioContexts: number}).audioContexts++; }
    };
  });
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/procedural.html');
  await page.locator('#play').waitFor({state: 'visible'});
  await page.waitForFunction(() => !(document.getElementById('play') as HTMLButtonElement).disabled);
  await page.locator('#seed').fill('42'); await page.locator('#seed').dispatchEvent('change');
  await page.getByRole('button', {name: 'Save selected pattern', exact: true}).click();
  await saved(page, s => s.vibes.some(v => v.replay.seed === 42));
  await page.locator('#volume').fill('0.27'); await page.locator('#volume').dispatchEvent('input');
  await page.locator('#volume').dispatchEvent('change'); await page.locator('#mute').click();
  await saved(page, s => s.preferences.volume === 0.27 && s.preferences.muted);
  await page.reload();
  await page.waitForFunction(() => !(document.getElementById('play') as HTMLButtonElement).disabled);
  await page.getByRole('button', {name: 'Refresh library', exact: true}).click();
  await page.getByRole('button', {name: 'Open stopped', exact: true}).first().click();
  await page.waitForFunction(() => (document.getElementById('seed') as HTMLInputElement).value === '42');
  assert.equal(await page.evaluate(() => (window as unknown as {audioContexts: number}).audioContexts), 0);
  assert.equal(await page.locator('#volume').inputValue(), '0.27');
  assert.match(await page.locator('#mute').innerText(), /unmute/i);
  report.checks.push('actual sampler saves, reloads and opens an exact pattern stopped, with preferences and no AudioContext');

  await page.locator('#play').click();
  let snapshot = await saved(page, s => s.history.some(e => e.kind === 'started' && 'replay' in e && e.replay.seed === 42));
  const starts = snapshot.history.filter(e => e.kind === 'started').length;
  await page.locator('#pause').click(); await page.waitForTimeout(250);
  await page.locator('#pause').click(); await page.waitForTimeout(300);
  assert.equal((await stored(page)).history.filter(e => e.kind === 'started').length, starts);
  await page.locator('#stop').click();
  snapshot = await saved(page, s => s.history.some(e => e.kind === 'stopped'));
  assert.equal(snapshot.history.filter(e => e.kind === 'started').length, starts);
  report.checks.push('native sampler pause/resume retains one history identity; explicit Stop records a terminal observation');

  await page.goto(origin + '/');
  await page.waitForFunction(() => !(document.getElementById('play') as HTMLButtonElement).disabled);
  assert.equal(await page.evaluate(() => (window as unknown as {audioContexts: number}).audioContexts), 0);
  await page.locator('#play').click();
  await saved(page, s => s.history.some(e => e.kind === 'started' && 'recording' in e));
  await page.locator('#stop').click();
  await saved(page, s => s.history.some(e => e.kind === 'stopped' && 'recording' in e));
  await page.getByRole('button', {name: 'Refresh library', exact: true}).click();
  assert.match(await page.locator('[data-library-history]').innerText(), /stopped/);
  report.checks.push('legacy DJ records exact recording references and renders shared browser history');

  await page.goto(origin + '/studio.html');
  await page.waitForFunction(() => /loaded/i.test(document.getElementById('global-status')?.textContent ?? ''));
  await page.getByRole('tab', {name: 'Library', exact: true}).click();
  await page.getByRole('button', {name: 'Refresh library', exact: true}).click();
  assert.match(await page.locator('[data-library-history]').innerText(), /stopped/);
  assert.equal((await stored(page)).vibes.length, 1);
  await page.setViewportSize({width: 390, height: 844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  await page.screenshot({path: fileURLToPath(new URL('studio-history-mobile.png', output)), fullPage: true});
  report.checks.push('Studio shares the persisted history and saved pattern; library panel fits a 390px viewport');

  // A future store must remain byte-for-byte intact and must not disable the player.
  const broken = await browser.newContext(), damaged = await broken.newPage();
  await damaged.goto(origin + '/');
  const raw = '{"schema_version":"future-library","owner":"preserve"}';
  await damaged.evaluate(async raw => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('eutonos-music-library', 1);
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('snapshots', 'readwrite'); tx.objectStore('snapshots').put(raw, 'current');
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
    }); db.close();
  }, raw);
  await damaged.reload();
  await damaged.waitForFunction(() => !(document.getElementById('play') as HTMLButtonElement).disabled);
  await damaged.getByRole('button', {name: 'Refresh library', exact: true}).click();
  assert.match(await damaged.locator('.library-history [role="status"]').innerText(), /invalid|version|schema|unsupported/i);
  await damaged.locator('#play').click(); await damaged.locator('#stop').click();
  const preserved = await damaged.evaluate(async () => {
    const load = (path: string) => import(path);
    const {IndexedDbLibraryStorage} = await load('/dist/src/library-indexeddb.js');
    const adapter = await IndexedDbLibraryStorage.open();
    try { return await adapter.read(); } finally { adapter.close(); }
  });
  assert.equal(preserved, raw);
  report.checks.push('future stored data survives page load and playback; storage failure stays local to the library panel');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify(report, null, 2));
} catch (error) { report.error = error instanceof Error ? error.stack ?? error.message : String(error); process.exitCode = 1; console.error(report.error); }
finally { await writeFile(new URL('report.json', output), JSON.stringify(report, null, 2) + '\n'); await browser?.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
