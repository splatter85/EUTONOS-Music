/**
 * EMF-S23 Chromium gate (transition editor, blind A/B, queue reorder suggestion). Run after build:
 * node dist/scripts/editor-ab-browser-check.js
 * Headless Chromium on an ephemeral loopback port (listen(0)); generated synthetic songs only, never owner audio. The relay
 * is not running here, so pins and A/B choices are kept in this browser's store (the relay path has Node tests).
 * Proves on the real Studio set page: the editor lists candidates and pins one; a blind A/B round completes with the
 * candidate names hidden until the choice and the choice is logged as em.ab-choice.v1; the A/B is refused while the set
 * plays; the reorder suggestion renders with before/after totals and Apply is off while Hold is on. Not listening, device
 * or owner-pack evidence.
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
const output = join(root, 'artifacts', 'editor-ab-browser');
await mkdir(output, {recursive: true});
const report = {platform: process.platform, node: process.version,
  source: execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim(),
  browser: '', checks: [] as string[], listed: [] as string[], pin: '', abRecord: null as unknown, reveal: '', reorder: '', error: ''};
const set = await buildSyntheticSet([
  {id: 'eab-120-a', bpm: 120, bars: 48, tonic: 9, mode: 'minor'},
  {id: 'eab-120-b', bpm: 120, bars: 48, tonic: 4, mode: 'minor'},
  {id: 'eab-120-c', bpm: 120, bars: 48, tonic: 2, mode: 'minor'},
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
  await waitContent(page, 'global-status', /loaded · 3 songs/);
  await page.locator('#set-audition > summary').click();
  await page.waitForFunction(() => (document.getElementById('audition-from') as HTMLSelectElement | null)?.options.length === 3);

  // ---------- transition editor ----------
  await page.locator('#audition-list-btn').click();
  await waitContent(page, 'audition-status', /^[1-9]\d* candidates? for /, 90000);
  const items = page.locator('#audition-list .audition-item');
  const count = await items.count();
  assert.ok(count >= 2, `at least two candidates listed (${count})`);
  report.listed = await page.locator('#audition-list .audition-label').allTextContents();
  assert.equal(await page.locator('#audition-list .audition-pin-btn').count(), count, 'every listed candidate has a pin button');
  await waitContent(page, 'audition-pin', /^No pin for this pair/);
  report.checks.push(`editor lists ${count} candidates for the pair, each with a pin button`);
  await items.nth(1).locator('.audition-pin-btn').click();
  await waitContent(page, 'audition-pin', /^Pinned for this pair: .*Saved in this browser only/);
  report.pin = await content(page, 'audition-pin');
  assert.equal(await items.nth(1).locator('.audition-pin-btn').textContent(), 'Pinned');
  assert.equal(await page.locator('#audition-unpin').isVisible(), true);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('eutonos-music.transition-pins.v1') ?? 'null') as {pins: Record<string, {active: boolean; key: string}>} | null);
  assert.ok(stored && Object.values(stored.pins).some(p => p.active), 'the pin is stored (browser store; no relay in this check)');
  assert.ok(Object.keys(stored!.pins).every(k => /^[0-9a-f]{64}:[0-9a-f]{64}$/.test(k)), 'the pair key is the two audio SHA-256');
  report.checks.push('one candidate pinned for the pair (pair key = two audio SHA-256), shown with an Unpin button');
  await page.locator('#audition-unpin').click();
  await waitContent(page, 'audition-pin', /^No pin for this pair/);
  await items.nth(1).locator('.audition-pin-btn').click();
  await waitContent(page, 'audition-pin', /^Pinned for this pair/);
  report.checks.push('unpin and re-pin work');

  // ---------- blind A/B ----------
  // Find two candidates whose offline preview passes the pre-check (an A/B needs two playable clips).
  const passing: string[] = [];
  for (let i = 0; i < count && passing.length < 2; i++) {
    const button = items.nth(i).locator('.audition-check');
    await button.click();
    await page.waitForFunction(() => !/^Checking /.test(document.getElementById('audition-result')?.textContent ?? ''), undefined, {timeout: 90000});
    if (/Playing the evaluator's offline render/.test(await content(page, 'audition-result'))) passing.push((await button.getAttribute('data-candidate'))!);
  }
  assert.equal(passing.length, 2, 'two listed candidates pass the pre-check');
  await page.locator('#audition-stop').click();
  for (const id of passing) await page.locator(`.audition-ab-pick[data-candidate="${id}"]`).check();
  assert.equal(await page.locator('#audition-ab-start').isEnabled(), true);
  const labels = report.listed.filter(l => l.trim().length > 0);
  await page.locator('#audition-ab-start').click();
  await waitContent(page, 'audition-ab-status', /^Blind A\/B ready/, 120000);
  const hiddenText = async (): Promise<string> => [await content(page, 'audition-ab-status'), await content(page, 'audition-ab-reveal'),
    await page.locator('#audition-ab-play-1').textContent(), await page.locator('#audition-ab-play-2').textContent()].join(' | ');
  const assertHidden = async (when: string): Promise<void> => {
    const shown = await hiddenText();
    for (const l of labels) assert.ok(!shown.includes(l), `${when}: "${l}" is not shown (${shown})`);
  };
  await assertHidden('before playing');
  assert.equal(await page.locator('#audition-ab-play-1').textContent(), 'Play clip 1');
  for (const slot of [1, 2] as const) {
    await page.locator(`#audition-ab-play-${slot}`).click();
    await waitContent(page, 'audition-ab-status', new RegExp(`^Playing clip ${slot}\\.`));
    await assertHidden(`while clip ${slot} plays`);
  }
  assert.equal(await page.evaluate(() => localStorage.getItem('eutonos-music.ab-choices.v1')), null, 'nothing is logged before the choice');
  await page.locator('#audition-ab-choose-second').click();
  await waitContent(page, 'audition-ab-reveal', /^Clip 1 was .+; clip 2 was .+\. You chose clip 2 /);
  report.reveal = await content(page, 'audition-ab-reveal');
  assert.match(report.reveal, /kept in this browser only/);
  const queue = await page.evaluate(() => JSON.parse(localStorage.getItem('eutonos-music.ab-choices.v1') ?? 'null') as {version: string; queue: Record<string, unknown>[]} | null);
  assert.ok(queue && queue.queue.length === 1, 'exactly one choice logged');
  const record = queue!.queue[0]!;
  report.abRecord = record;
  assert.equal(record.version, 'em.ab-choice.v1'); assert.equal(record.protocol, 'blind-ab@1'); assert.equal(record.choice, 'second');
  assert.deepEqual(Object.keys(record).sort(), ['at', 'band', 'candidates', 'choice', 'id', 'order', 'pair', 'protocol', 'seed', 'settings', 'version', 'winner']);
  assert.equal(typeof record.seed, 'number'); assert.ok(typeof record.winner === 'string');
  assert.equal(await page.locator('#audition-ab-choose-first').isEnabled(), false, 'one choice per round');
  report.checks.push('blind A/B: two clips played as Clip 1/Clip 2 with names hidden; the choice was logged as em.ab-choice.v1 and only then revealed');

  // Refused while the set plays.
  for (const id of passing) await page.locator(`.audition-ab-pick[data-candidate="${id}"]`).check();
  await page.locator('#dj-play').click();
  await waitContent(page, 'dj-now', /eab-120-/);
  await page.locator('#audition-ab-start').click();
  await waitContent(page, 'audition-ab-status', /^Refused: the set is playing/);
  report.checks.push('an A/B is refused while the set plays');
  await page.locator('#dj-stop').click();
  assert.equal(await content(page, 'set-pair-search'), 'Pair search off.', 'pair search stays off');

  // ---------- queue reorder suggestion ----------
  await page.locator('#set-reorder > summary').click();
  const queueBefore = await page.locator('#dj-queue li span:first-child').allInnerTexts();
  assert.ok(queueBefore.length >= 2, `the set queue has songs (${queueBefore.length})`);
  await page.locator('#reorder-suggest').click();
  await waitContent(page, 'reorder-totals', /^Modelled total: now -?\d+\.\d{3}, suggested -?\d+\.\d{3} \((exact|approximate|none)/, 120000);
  report.reorder = `${await content(page, 'reorder-status')} | ${await content(page, 'reorder-totals')}`;
  assert.equal(await page.locator('#reorder-list li').count(), queueBefore.length, 'the suggested order lists every queued song');
  assert.deepEqual(await page.locator('#dj-queue li span:first-child').allInnerTexts(), queueBefore, 'suggesting changes nothing');
  report.checks.push('reorder suggestion renders with before/after modelled totals; the queue is unchanged until Apply');
  await page.locator('#dj-hold').click();
  await page.waitForFunction(() => document.getElementById('dj-hold')?.getAttribute('aria-pressed') === 'true');
  assert.equal(await page.locator('#reorder-apply').isEnabled(), false, 'Apply is off while Hold is on');
  await page.locator('#dj-hold').click();
  await page.waitForFunction(() => document.getElementById('dj-hold')?.getAttribute('aria-pressed') === 'false');
  if (await page.locator('#reorder-apply').isEnabled()) {
    await page.locator('#reorder-apply').click();
    await waitContent(page, 'reorder-status', /^Applied: \d+ moves? through the normal queue controls\./);
    const after = await page.locator('#dj-queue li span:first-child').allInnerTexts();
    assert.notDeepEqual(after, queueBefore, 'Apply moved songs through the manual queue path');
    report.checks.push('Apply is off while Hold is on; Apply moved the queue through the normal reorder controls');
  } else report.checks.push('Apply is off while Hold is on; the current order was already the best modelled order (nothing to apply)');

  await page.setViewportSize({width: 390, height: 900});
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `no horizontal scroll at phone width (overflow ${overflow}px)`);
  report.checks.push('no horizontal page scroll at 390 px');
  assert.deepEqual(errors, []);
  console.log(`Editor/A-B browser check passed (${report.checks.length} checks, ${report.browser}).`);
  console.log('  ' + report.reorder);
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
