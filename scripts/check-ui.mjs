import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const browserPath = process.env.HARNESS_BROWSER ?? join(
  process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)',
  'Microsoft/Edge/Application/msedge.exe',
);
const dir = await mkdtemp(join(tmpdir(), 'harness-headless-'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let loaded = true;
let engineAvailable = true;
let resumeModelDiscovery;
const initialModels = new Promise((resolve) => { resumeModelDiscovery = resolve; });
const fake = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/api/tags') {
    await initialModels;
    if (!engineAvailable) return res.writeHead(503).end();
    return res.end(JSON.stringify({models:[{name:'local-test',size:400 * 1024 ** 2}]}));
  }
  if (req.url === '/api/ps') return res.end(JSON.stringify({models:loaded ? [{name:'local-test',size_vram:550 * 1024 ** 2}] : []}));
  for await (const _ of req) {}
  if (req.url === '/api/generate') {
    loaded = false;
    return res.end(JSON.stringify({ done: true }));
  }
  res.write(JSON.stringify({message:{content:'Ответ '},done:false})+'\n');
  await sleep(900);
  if (!res.destroyed) res.end(JSON.stringify({message:{content:'сохранён.'},done:true})+'\n');
});
await new Promise(r => fake.listen(0,'127.0.0.1',r));
const app = spawn(process.execPath,['server.mjs'],{env:{...process.env,HARNESS_PORT:'0',HARNESS_DATA_DIR:join(dir,'data'),HARNESS_OLLAMA_PORT:String(fake.address().port)},stdio:['ignore','pipe','inherit'],windowsHide:true});
let browser, ws, origin, output = '';
try {
  app.stdout.on('data', c => {output += c; origin = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]});
  for (let i=0; !origin && i<100; i++) await sleep(50);
  assert.ok(origin, 'Harness must start');
  const profile = join(dir,'browser');
  browser = spawn(browserPath,['--headless','--disable-gpu','--no-first-run','--disable-background-networking','--no-proxy-server','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore',windowsHide:true});
  let port;
  for (let i=0; !port && i<120; i++) {
    try { port = (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]; } catch { await sleep(50); }
  }
  let pages, devToolsError;
  for (let i=0;!pages && i<20;i++) {
    try {
      pages=await (await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(300)})).json();
    } catch (error) { devToolsError=error; await sleep(125); }
  }
  if (!pages) throw devToolsError;
  ws = new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);
  await once(ws,'open');
  let sequence = 0;
  const pending = new Map();
  ws.addEventListener('message', ({data}) => {
    const msg = JSON.parse(data);
    if (!pending.has(msg.id)) return;
    const {resolve,reject} = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(Error(msg.error.message)); else resolve(msg.result);
  });
  const call = (method,params={}) => new Promise((resolve,reject) => {
    const id = ++sequence;
    pending.set(id,{resolve,reject});
    ws.send(JSON.stringify({id,method,params}));
  });
  const js = async expression => (await call('Runtime.evaluate',{expression,returnByValue:true})).result.value;
  const wait = async (expr,msg) => {
    for (let i=0;i<100;i++) {
      if (await js(expr)) return;
      await sleep(50);
    }
    throw Error(msg);
  };
  async function size(width,height,scheme) {
    await call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:scheme}]});
  }
  async function shot(name) {
    const result = await call('Page.captureScreenshot',{format:'png'});
    await writeFile(join(dir,name),Buffer.from(result.data,'base64'));
  }
  async function send(content) {
    await js(`document.querySelector('#prompt').value = ${JSON.stringify(content)}; document.querySelector('#prompt').dispatchEvent(new Event('input')); document.querySelector('#composer').requestSubmit()`);
  }
  await size(1280,800,'light');
  await call('Page.navigate',{url:origin});
  await wait("document.querySelector('#open-library')?.disabled", 'Model library opened before initial discovery');
  resumeModelDiscovery();
  await wait("document.querySelector('#model')?.value === 'local-test'",'Model list failed');
  assert.equal(await js("document.querySelector('#open-library').disabled"), false);
  await shot('desktop.png');
  await send('Проверка истории');
  await wait("document.querySelector('#messages')?.textContent.includes('Ответ ')",'First stream chunk failed');
  await wait("document.querySelector('#notice')?.textContent === 'Ответ сохранён.'",'Stream did not complete');
  await call('Page.reload');
  await wait("document.querySelector('#chat-list button')?.textContent === 'Проверка истории'",'Chat was not restored in list');
  await js("document.querySelector('#chat-list button').click()");
  await wait("document.querySelector('#messages')?.textContent.includes('Ответ сохранён.')",'Reply was not restored');
  await size(390,740,'dark');
  assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'),true);
  await shot('compact.png');
  await js("document.querySelector('#open-library').click()");
  await wait("document.querySelector('#library-list').textContent.includes('550 МиБ VRAM')",'Model library did not show allocated VRAM');
  await shot('model-library.png');
  await js("document.querySelector('#library-list button').click()");
  await wait("document.querySelector('#library-notice').textContent === 'Модель выгружена.'",'Model unload did not update the library');
  assert.equal(loaded, false);
  await js("document.querySelector('#library form button').click()");
  await send('Проверка отмены');
  await wait("!document.querySelector('#stop').hidden",'Stop button not present');
  await wait("(document.querySelector('#messages')?.textContent.match(/Ответ/g) || []).length === 2",'Partial answer not displayed');
  await js(String.raw`window.stopGets = 0;
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (url, options) => {
      const response = await nativeFetch(url, options);
      if (/^\/api\/chats\/[a-f0-9-]+$/.test(url) && ++window.stopGets === 1) {
        const data = await response.json();
        data.chat.messages.at(-1).status = 'pending';
        return Response.json(data);
      }
      return response;
    };
    document.querySelector('#stop').click();`);
  await wait("document.querySelector('#notice')?.textContent === 'Генерация остановлена.'",'Stop UI did not recover');
  assert.ok(await js('window.stopGets >= 2'), 'UI must retry a stale pending result after Stop');
  assert.ok(await js("document.querySelector('#messages li:last-child small')?.textContent === 'Прервано'"));
  engineAvailable = false;
  await js("document.querySelector('#open-library').click()");
  await wait("document.querySelector('#model').disabled && document.querySelector('#model').value === ''",
    'Disconnected model remained available in the composer');
  assert.ok(await js("document.querySelector('#send').disabled"));
  console.log('Headless UI, cancellation and model library regressions PASS:',dir);
} finally {
  resumeModelDiscovery();
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ id: 1000000, method: 'Browser.close' }));
    await Promise.race([once(browser, 'exit'), sleep(300)]);
  }
  ws?.close();
  if (browser?.exitCode === null) browser.kill();
  app.kill();
  fake.closeAllConnections();
  fake.close();
}
