/**
 * Transition engine increment 8 (engine-audition@1) Chromium gate. Run after build: node dist/scripts/audition-browser-check.js
 * Headless Chromium on an ephemeral loopback port (listen(0)); generated synthetic songs only, never owner audio.
 * Proves on the real Studio set page: the audition panel renders, lists ranked candidates for a fixture pair, a checked
 * candidate's offline preview render completes and starts in the preview context, a rating is recorded, checking is
 * refused while the set plays, and pair search stays off. Not listening, device or owner-pack evidence.
 */
import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, type Browser, type Page} from 'playwright';
import {createDemoServer} from './serve.js';
import {buildSyntheticSet} from '../tests/helpers/synthetic-set.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = join(root, 'artifacts', 'audition-browser');
await mkdir(output, {recursive: true});
const report = {platform: process.platform, node: process.version,
  source: execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim(),
  browser: '', checks: [] as string[], listed: [] as string[], tried: [] as string[], result: '', rated: '', error: ''};
const set = await buildSyntheticSet([
  {id: 'aud-120-a', bpm: 120, bars: 48, tonic: 9, mode: 'minor'},
  {id: 'aud-120-b', bpm: 120, bars: 48, tonic: 4, mode: 'minor'},
]);
const server = createDemoServer(root);
let browser: Browser | undefined;
const errors: string[] = [];
const content = (page: Page, id: string) => page.evaluate(target => document.getElementById(target)?.textContent ?? '', id);
async function waitContent(page: Page, id: string, pattern: RegExp, timeout = 30000): Promise<void> {
  try {
    await page.waitForFunction(([target, source]) => new RegExp(source!).test(document.getElementById(target!)?.textContent ?? ''), [id, pattern.source], {timeout});
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : error}; ${id}: ${await content(page, id)}`);
  }
}
try {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  browser = await chromium.launch({headless: true, args: ['--autoplay-policy=no-user-gesture-required']});
  report.browser = browser.version();
  const context = await browser.newContext({viewport: {width: 1280, height: 1100}});
  context.setDefaultTimeout(30000);
  await context.route('http://127.0.0.1:7870/**', route => route.abort('connectionrefused'));
  await context.route(url => /^\/local\/s16-rated(?:\/|$)/.test(url.pathname), async route => {
    const path = new URL(route.request().url()).pathname.replace('/local/s16-rated/', '');
    if (!/^(?:catalog\.json|pack\/(?:audio\/)?[a-zA-Z0-9_-]+\.(?:json|md|wav))$/.test(path)) return route.fulfill({status: 404});
    try { return await route.fulfill({body: await readFile(join(set.out, ...path.split('/')))}); }
    catch { return route.fulfill({status: 404}); }
  });
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));

  const page = await context.newPage();
  await page.goto(origin + '/studio.html?pack=set&dossiers=off');
  await waitContent(page, 'global-status', /loaded · 2 songs/);
  await page.locator('#set-audition > summary').click();
  await page.waitForFunction(() => (document.getElementById('audition-from') as HTMLSelectElement | null)?.options.length === 2);
  assert.notEqual(await page.locator('#audition-from').inputValue(), await page.locator('#audition-to').inputValue());
  report.checks.push('audition panel renders with both song pickers filled (two different songs)');

  await page.locator('#audition-list-btn').click();
  await waitContent(page, 'audition-status', /^[1-9]\d* candidates? for /, 90000);
  const items = page.locator('#audition-list .audition-item');
  const count = await items.count();
  assert.ok(count > 0);
  report.listed = (await page.locator('#audition-list .audition-label').allTextContents());
  const notes = await page.locator('#audition-list .audition-notes').allTextContents();
  assert.ok(notes.every(n => /model /.test(n) && /learning /.test(n) && /claims: judged as /.test(n)), 'each candidate is annotated');
  report.checks.push(`ranked candidates listed for the fixture pair (${count}), each with model, learning and claims notes`);

  let played = false;
  for (let i = 0; i < count && !played; i++) {
    await items.nth(i).locator('.audition-check').click();
    await page.waitForFunction(() => !/^Checking /.test(document.getElementById('audition-result')?.textContent ?? ''), undefined, {timeout: 90000});
    const result = await content(page, 'audition-result');
    report.tried.push(result);
    if (/Playing the evaluator's offline render/.test(result)) { played = true; report.result = result; }
  }
  assert.ok(played, 'one listed candidate passed the pre-check and its preview render completed: ' + await content(page, 'audition-result'));
  assert.equal(await page.locator('#audition-stop').isEnabled(), true, 'the preview is playing');
  for (const r of ['love', 'like', 'ok', 'dislike']) assert.equal(await page.locator(`#audition-rate-${r}`).isEnabled(), true);
  report.checks.push('a checked candidate rendered offline and started in the separate preview context');

  await page.locator('#audition-rate-like').click();
  await waitContent(page, 'audition-rate-note', /^Rated Like: /);
  report.rated = await content(page, 'audition-rate-note');
  report.checks.push('the rating was recorded through the feedback store');

  await page.locator('#audition-stop').click();
  assert.equal(await page.locator('#audition-stop').isEnabled(), false);
  assert.equal(await content(page, 'set-pair-search'), 'Pair search off.', 'pair search stays off');
  await page.locator('#dj-play').click();
  await waitContent(page, 'dj-now', /aud-120-a/);
  await items.nth(0).locator('.audition-check').click();
  await waitContent(page, 'audition-result', /^Refused: the set is playing/);
  report.checks.push('checking is refused while the set plays');
  await page.locator('#dj-stop').click();

  await page.setViewportSize({width: 390, height: 900});
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `no horizontal scroll at phone width (overflow ${overflow}px)`);
  report.checks.push('no horizontal page scroll at 390 px');
  assert.deepEqual(errors, []);
  console.log(`Audition browser check passed (${report.checks.length} checks, ${report.browser}).`);
  console.log('  ' + report.result);
} catch (error) {
  report.error = error instanceof Error ? error.stack ?? error.message : String(error);
  if (errors.length) report.error += `\nPage errors: ${errors.join(' | ')}`;
  process.exitCode = 1;
  console.error(report.error);
} finally {
  await browser?.close();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await set.cleanup();
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
}
