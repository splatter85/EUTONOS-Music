/** S12 assembled real MC assets + real Music page, with synthetic MC APIs.
 * Usage: node dist/scripts/mc-browser-check.js --mc-root PATH
 * Never reads live sessions/settings, starts the installed dashboard or exposes a network listener. */
import assert from 'node:assert/strict';
import {createServer, type Server} from 'node:http';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {join, resolve, extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, type Browser, type Page} from 'playwright';
import {createDemoServer} from './serve.js';
const mcArg = process.argv.indexOf('--mc-root');
if (mcArg < 0 || !process.argv[mcArg + 1]) throw new Error('Supply the EUTONOS source checkout with --mc-root PATH.');
const mcRoot = resolve(process.argv[mcArg + 1]!);
const root = fileURLToPath(new URL('../../', import.meta.url));
const output = new URL('../../artifacts/mc-browser/', import.meta.url);
await mkdir(output, {recursive: true});
const source = (cwd: string) => execFileSync('git', ['rev-parse', 'HEAD'], {cwd, encoding: 'utf8'}).trim();
const report = {platform: process.platform, node: process.version, browser: '', musicSource: source(root),
  mcSource: source(mcRoot), fixtureApis: true, assets: {} as Record<string,string>, checks: [] as string[],
  pageErrors: [] as string[], error: ''};
const snapshot = JSON.parse(await readFile(join(mcRoot, 'tests/fixtures/mission_control/small.json'), 'utf8'));
const wave = await readFile(join(root, 'fixtures/s01/audio/s01-recording-a.wav'));
const mime: Record<string,string> = {'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.png':'image/png'};
const policy = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; frame-src 'self' http://127.0.0.1:* http://localhost:*";
const mc = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname;
  const json = (body: unknown) => {response.writeHead(200, {'Content-Type':'application/json'}); response.end(JSON.stringify(body));};
  if (request.method !== 'GET') { response.writeHead(405); response.end(); return; }
  if (path === '/api/v1/music/start' || path === '/api/v1/music/track') {
    response.writeHead(200, {'Content-Type':'audio/wav'}); response.end(wave); return;
  }
  if (path.startsWith('/api/')) {
    if (path.endsWith('/snapshot')) return json({ok:true,...snapshot});
    if (path.endsWith('/projects')) return json({profile:'eutonos.mission-control.projects.v1',projects:[]});
    if (path.endsWith('/live')) return json({profile:'eutonos.mission-control.live.v1',sessions:[]});
    if (path.endsWith('/map-scope')) return json({profile:'eutonos.mission-control.map-scope.v1',scope:snapshot.map_scope,
      sources:snapshot.sources.map((s: {source:string})=>s.source)});
    if (path.endsWith('/settings-token')) return json({settings_token:'synthetic-token'});
    if (path.endsWith('/music/tracks')) return json({tracks:[{name:'fixture.wav',title:'Synthetic folder fixture'}]});
    return json({ok:true,messages:[],items:[],sessions:[],projects:[]});
  }
  const name = path.slice(1);
  if (!/^[a-zA-Z0-9_.-]+\.(?:js|css|html|svg|png)$/.test(name)) {response.writeHead(404);response.end();return;}
  const folder = name.endsWith('.png') ? 'dashboard_assets' : 'dashboard_static';
  try {
    const bytes = await readFile(join(mcRoot,'src/eutonos',folder,name));
    report.assets[name] = createHash('sha256').update(bytes).digest('hex');
    response.writeHead(200, {'Content-Type':mime[extname(name)]!, 'Content-Security-Policy':policy});
    response.end(bytes);
  } catch {response.writeHead(404);response.end();}
})().catch(error=>{response.writeHead(500);response.end(String(error));});});
const music = createDemoServer(root); let browser: Browser | undefined, page: Page | undefined;
async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const address=server.address(); assert.ok(address && typeof address!=='string');
  return 'http://127.0.0.1:'+address.port;
}
try {
  const musicOrigin=await listen(music), mcOrigin=await listen(mc);
  browser=await chromium.launch({headless:true}); report.browser=browser.version();
  const context=await browser.newContext({viewport:{width:1280,height:1000}});
  await context.addInitScript(() => {
    const Native=window.AudioContext;
    (window as unknown as {audioContexts:number}).audioContexts=0;
    window.AudioContext=class extends Native {
      constructor(options?:AudioContextOptions){super(options);(window as unknown as {audioContexts:number}).audioContexts++;}
    };
  });
  page=await context.newPage(); page.on('pageerror',error=>report.pageErrors.push(error.message));
  await page.goto(mcOrigin+'/mission_control_map.html');
  await page.waitForFunction(()=>!!(window as any).MCViewHost && !!(window as any).mcGalaxyView);
  await page.evaluate(()=>(window as any).MCViewHost.setView('galaxy'));
  await page.getByRole('button',{name:'Load galaxy map',exact:true}).click();
  await page.locator('.gv-volume-button').click();
  await page.waitForFunction(()=>(window as any).mcGalaxyView.music().playing);
  await page.getByLabel('EUTONOS Music DJ',{exact:true}).click();
  await page.getByLabel('Music URL',{exact:true}).fill(musicOrigin+'/');
  await page.getByRole('button',{name:'Connect DJ',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.mc-dj-status')?.textContent?.startsWith('Connected. Requested:'));
  const frame=page.frameLocator('.mc-dj-frame iframe');
  assert.equal(await frame.locator('body').evaluate(()=>(window as any).audioContexts),0);
  assert.deepEqual(await page.evaluate(()=>{const s=(window as any).mcGalaxyView.music();return {playing:s.playing,wanted:s.wanted};}),
    {playing:false,wanted:false});
  report.checks.push('real Galaxy view mounts the adapter; explicit Connect pauses folder audio and opens the real DJ stopped');

  await frame.locator('#state').selectOption('drive'); await frame.locator('#apply-state').click();
  await page.waitForFunction(()=>document.querySelector('.mc-dj-status')?.textContent?.includes('Requested: drive'));
  await frame.locator('#hold').click();
  await page.waitForFunction(()=>document.querySelector('.mc-dj-status')?.textContent?.includes('/ Hold'));
  await frame.locator('#genre').fill('not-in-this-pack'); await frame.locator('#apply-genre').click();
  assert.match(await frame.locator('#error').innerText(), /held/i);
  await frame.locator('#hold').click(); await frame.locator('#apply-genre').click();
  assert.match(await frame.locator('#error').innerText(), /genre/i);
  await frame.locator('#play').click();
  await page.waitForFunction(()=>document.querySelector('.mc-dj-status')?.textContent?.includes('Renderer: playing / running'));
  await frame.locator('#next-song').click();
  assert.equal(await frame.locator('body').evaluate(()=>(window as any).audioContexts),1);
  const observer=await context.newPage(); await observer.goto(musicOrigin+'/');
  const held=await observer.evaluate(async()=>(await navigator.locks.query()).held?.filter(l=>l.name==='eutonos-music-s02-playback').length);
  assert.equal(held,1);
  await observer.close();
  report.checks.push('state, Hold, genre rejection, Play and Next use the existing controller; one Music audio context and ownership lock');

  const spoof = await page.evaluate(() => {
    const node = document.querySelector('.mc-dj-status')!, before = node.textContent;
    window.dispatchEvent(new MessageEvent('message', {origin: location.origin, source: window,
      data: {protocol:'eutonos.music.embed.v1', session:'forged', status:{ready:true,
        requested:{state:'spoof',genre:null,hold:false},planned:null,renderer:null}}}));
    return {before, after:node.textContent};
  });
  assert.equal(spoof.after, spoof.before);
  await page.getByRole('button',{name:'Disconnect DJ',exact:true}).click();
  assert.equal(await page.locator('.mc-dj-frame iframe').count(),0);
  assert.equal(await page.evaluate(()=>(window as any).mcGalaxyView.music().wanted),false);
  const released = await context.newPage(); await released.goto(musicOrigin+'/');
  assert.equal(await released.evaluate(async () => (await navigator.locks.query()).held?.filter(l => l.name === 'eutonos-music-s02-playback').length), 0);
  await released.close();
  await page.getByRole('button',{name:'Close DJ',exact:true}).click();
  await page.locator('.gv-volume-button').click();
  await page.waitForFunction(()=>(window as any).mcGalaxyView.music().playing, null, {timeout: 2500});
  await page.getByLabel('EUTONOS Music DJ',{exact:true}).click();
  await page.getByRole('button',{name:'Connect DJ',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.mc-dj-status')?.textContent?.startsWith('Connected. Requested:'));
  assert.equal(await page.frameLocator('.mc-dj-frame iframe').locator('body').evaluate(()=>(window as any).audioContexts),0);
  report.checks.push('disconnect destroys the DJ; one explicit speaker click resumes folder playback; reconnect starts stopped');

  await page.setViewportSize({width:390,height:844});
  const rect=await page.locator('.mc-dj-panel').boundingBox(); assert.ok(rect && rect.x>=0 && rect.x+rect.width<=391);
  await page.screenshot({path:fileURLToPath(new URL('mc-dj-mobile.png',output)),fullPage:true});
  await page.evaluate(()=>(window as any).MCViewHost.setView('default'));
  assert.equal(await page.locator('.mc-dj-frame iframe').count(),0);
  report.checks.push('390px connection panel fits; switching away from Galaxy removes the music page');

  await page.evaluate(()=>(window as any).MCViewHost.setView('galaxy'));
  await page.locator('.mc-dj-connection').evaluate(e=>(e as HTMLDetailsElement).open=true);
  await page.getByLabel('Music URL',{exact:true}).fill('https://example.invalid/');
  await page.getByRole('button',{name:'Connect DJ',exact:true}).click();
  assert.equal(await page.locator('.mc-dj-frame iframe').count(),0);
  assert.match(await page.locator('.mc-dj-status').innerText(),/loopback/);
  await new Promise<void>(resolve=>music.close(()=>resolve()));
  await page.getByLabel('Music URL',{exact:true}).fill(musicOrigin+'/');
  await page.getByRole('button',{name:'Connect DJ',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.mc-dj-status')?.textContent?.includes('unavailable'),null,{timeout:16000});
  assert.equal(await page.locator('.mc-dj-frame iframe').count(),0);
  await page.evaluate(()=>(window as any).MCViewHost.setView('default'));
  assert.equal(await page.evaluate(()=>(window as any).MCViewHost.active('default')),true);
  report.checks.push('external endpoint refused; unavailable Music times out locally while MC navigation remains usable');
  assert.deepEqual(report.pageErrors,[]);
  console.log(JSON.stringify(report,null,2));
} catch(error){report.error=error instanceof Error?error.stack??error.message:String(error);process.exitCode=1;console.error(report.error);
  await page?.screenshot({path:fileURLToPath(new URL('failure.png',output)),fullPage:true}).catch(()=>{});}
finally{await writeFile(new URL('report.json',output),JSON.stringify(report,null,2)+'\n');await browser?.close();
  await Promise.all([new Promise<void>(resolve=>music.close(()=>resolve())),new Promise<void>(resolve=>mc.close(()=>resolve()))]);}
