import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer, parseRequestPath } from '../scripts/dev-server.mjs';
import { validateWorkspace } from '../scripts/check.mjs';
import { loadAppIntegrations } from '../scripts/app-integrations.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'portal-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['portal/js', 'portal/config', 'apps/reports', 'data', 'services', 'deploy']) {
    await mkdir(path.join(root, directory), { recursive: true });
  }
  await Promise.all([
    writeFile(path.join(root, 'portal/index.html'), '<title>portal</title>'),
    writeFile(path.join(root, 'portal/app.css'), 'body { margin: 0; }'),
    writeFile(path.join(root, 'portal/js/app.js'), 'export const ready = true;'),
    writeFile(path.join(root, 'apps/reports/index.html'), '<title>reports</title>'),
    writeFile(path.join(root, 'data/private.txt'), 'private fixture'),
    writeFile(path.join(root, 'portal/web.config'), 'private config fixture'),
  ]);
  return root;
}

function request(port, url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function serve(t, root, applications = {
    reports: { type: 'static', root: path.join(root, 'apps/reports'), entry: 'index.html', publicPaths: ['index.html'] },
}) {
  const server = createServer({ root, applications });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return server.address().port;
}

test('preview serves portal and explicit static mounts, including correct HEAD and MIME', async t => {
  const root = await fixture(t);
  const port = await serve(t, root);
  for (const [url, title] of [['/', 'portal'], ['/reports/', 'reports']]) {
    const page = await request(port, url);
    assert.equal(page.body, '<title>' + title + '</title>');
    assert.equal(page.headers['x-frame-options'], undefined);
    assert.doesNotMatch(page.headers['content-security-policy'] ?? '', /frame-ancestors/i);
  }
  const js = await request(port, '/js/app.js');
  assert.match(js.headers['content-type'], /javascript/);
  for (const asset of [js, await request(port, '/app.css'), await request(port, '/')]) {
    assert.equal(asset.status, 200);
    assert.match(asset.headers['cache-control'], /\bno-store\b/);
  }
  const head = await request(port, '/reports/', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal(Number(head.headers['content-length']), Buffer.byteLength('<title>reports</title>'));
  const escaped = await request(port, '/j%73?view=a%20b');
  assert.equal(escaped.headers.location, './j%73/?view=a%20b');
  const redirect = await request(port, '/reports?view=all');
  assert.equal(redirect.status, 308);
  const outer = 'https://portal.test/hima-apps/session/reports';
  assert.equal(new URL(redirect.headers.location, outer + '?view=all').href, outer + '/?view=all');
  assert.equal(new URL(redirect.headers.location, 'https://portal.test/reports').pathname, '/reports/');
  assert.equal((await request(port, '/', 'POST')).status, 405);
});

test('proxy keeps raw paths and queries while file restrictions stay on static mounts', async t => {
  const root = await fixture(t);
  const backend = http.createServer((req, res) => res.end(req.url));
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => backend.close(resolve)));
  const proxy = {type:'proxy', target:'http://127.0.0.1:' + backend.address().port, stripPrefix:true, rootRoutes:[]};
  const port = await serve(t, root, {
    sample: proxy, intact: {...proxy, stripPrefix:false},
    reports: {type:'static', root:path.join(root, 'apps/reports'), entry:'index.html', publicPaths:['scripts/']}
  });
  for (const [url, expected] of [
    ['/s%61mple/api/data/%E6%9C%88?key=a%20b&k=%25', '/api/data/%E6%9C%88?key=a%20b&k=%25'],
    ['/sample/scripts/widget.js', '/scripts/widget.js'],
    ['/intact/api/logs/?time=12:30', '/intact/api/logs/?time=12:30']
  ]) {
    const result = await request(port, url);
    assert.equal(result.status, 200);
    assert.equal(result.body, expected);
  }
  assert.equal((await request(port, '/s%61mple?x=/test')).headers.location, './s%61mple/?x=/test');
  assert.equal((await request(port, '/reports/scripts/widget.js')).status, 400);
  assert.equal((await request(port, '/sample/../data/file')).status, 400);
});

test('unknown applications and files produce 404 instead of portal fallbacks', async t => {
  const root = await fixture(t);
  await mkdir(path.join(root, 'apps/orderiq'));
  await writeFile(path.join(root, 'apps/orderiq/index.html'), '<title>Retired static report</title>');
  assert.deepEqual(await loadAppIntegrations(root), {});
  const port = await serve(t, root, null);
  for (const url of ['/orderiq/', '/unknown/', '/sop/', '/leads/', '/forecast/', '/reports/missing.js', '/constructor/', '/toString/']) {
    const result = await request(port, url);
    assert.equal(result.status, 404, url);
    assert.equal(result.body, 'Not found');
  }
});

test('private paths, traversal, Windows alternate streams and encoded evasions are rejected', async t => {
  const port = await serve(t, await fixture(t));
  for (const url of [
    '/../data/private.txt', '/reports/../../data/private.txt', '/%2e%2e/data/private.txt',
    '/reports/%252e%252e/data/private.txt', '/reports%2f..%2fdata/private.txt',
    '/reports%5c..%5cdata/private.txt', '/reports\\..\\data/private.txt',
    '/data/private.txt', '/services/main.py', '/deploy/config.json', '/.git/config',
    '/.env', '/web.config', '/WEB.CONFIG', '/js/app.js::$DATA', '/js/app.js.', '/%00', '/bad%zz',
  ]) {
    const result = await request(port, url);
    assert.equal(result.status, 400, url);
    assert.doesNotMatch(result.body, /private fixture|private config fixture/);
  }
  assert.throws(() => parseRequestPath('http://evil.test/data/'));
});

test('public directory links cannot expose private files', async t => {
  const root = await fixture(t);
  try { await symlink(path.join(root, 'data'), path.join(root, 'portal/public-link'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Directory links are unavailable in this sandbox'); throw error; }
  const port = await serve(t, root);
  assert.equal((await request(port, '/public-link/private.txt')).status, 403);
});

test('ready static apps require artifacts while pending and hidden apps do not', async t => {
  const root = await fixture(t);
  await writeFile(path.join(root,'package.json'), JSON.stringify({version:'1.2.3'}));
  const raw = { platform: { name: '检查', defaultApp: 'home', version:'1.2.3' }, groups: [{ id: 'business', name: '业务', apps: [
    { id: 'reports', name: '报表', url: '/reports/', enabled: true, status: 'ready' },
    { id: 'forecast', name: '预测', url: '/forecast/', enabled: false, status: 'ready' },
    { id: 'sop', name: '计划', url: '/sop/', enabled: true, status: 'pending' },
  ] }] };
  await mkdir(path.join(root, 'integration'));
  await writeFile(path.join(root, 'integration/apps.json'), JSON.stringify({applications:{reports:{type:'static',root:'apps/reports',entry:'index.html',publicPaths:['index.html']},forecast:{type:'static',root:'apps/forecast',entry:'index.html',publicPaths:['index.html']}}}));
  const save = () => writeFile(path.join(root, 'portal/config/apps.json'), JSON.stringify(raw));
  await save();
  assert.equal((await validateWorkspace(root)).warnings.length, 0);
  raw.platform.version='1.2.4';await save();
  await assert.rejects(validateWorkspace(root), /版本不一致/);
  raw.platform.version='1.2.3';
  raw.groups[0].apps[1].enabled = true;
  await save();
  await assert.rejects(validateWorkspace(root), /forecast/);
  raw.groups[0].apps[1].status = 'pending';
  raw.groups[0].apps[0].url = '/wrong/';
  await save();
  await assert.rejects(validateWorkspace(root), /挂载不一致/);
});

test('registry gates active mounts and ready routes before startup', async t => {
  const root=await fixture(t);
  await mkdir(path.join(root,'integration'));
  await writeFile(path.join(root,'package.json'),JSON.stringify({version:'1'}));
  const entries=[
    {id:'sample',name:'Example',url:'/sample/',enabled:true,status:'ready'},
    {id:'sop',name:'SOP',url:'/sop/',enabled:true,status:'ready'}
  ];
  const save=()=>writeFile(path.join(root,'portal/config/apps.json'),JSON.stringify({
    platform:{name:'Fixture',version:'1'},groups:[{id:'main',name:'Main',apps:entries}]
  }));
  await save();
  await assert.rejects(validateWorkspace(root),/sample.*缺少接入映射/);
  const proxy={type:'proxy',target:'http://127.0.0.1:8765',rootRoutes:[],stripPrefix:true,
    healthPath:'/health',healthKeys:['app'],healthExpected:{app:'sample'},start:null};
  await writeFile(path.join(root,'integration/apps.json'),JSON.stringify({applications:{sample:proxy,orphan:proxy}}));
  assert.deepEqual(Object.keys(await loadAppIntegrations(root)),['sample']);
  assert.equal((await validateWorkspace(root)).warnings.length,2);
  const invalid={...proxy,start:{cwd:'.',command:'node',args:[],versionFiles:['../outside.py']}};
  await writeFile(path.join(root,'integration/apps.json'),JSON.stringify({applications:{sample:invalid}}));
  await assert.rejects(validateWorkspace(root),/versionFiles/);
  await writeFile(path.join(root,'integration/apps.json'),JSON.stringify({applications:{sample:proxy}}));
  entries[0].url='/wrong/';await save();
  await assert.rejects(validateWorkspace(root),/sample.*挂载不一致/);
  entries[0].enabled=false;entries[1].enabled=false;await save();
  const {isAppEnabled}=await import('../scripts/app-integrations.mjs');
  assert.equal(await isAppEnabled(root,'sop'),false);
  assert.deepEqual(await loadAppIntegrations(root),{});
  assert.equal((await validateWorkspace(root)).warnings.length,0);
});

test('large files stream complete bytes, support HEAD and release interrupted downloads', async t => {
  const root=await fixture(t);
  const value='xyz'.repeat(1024*1024);
  await writeFile(path.join(root,'portal/large.html'),value);
  const port=await serve(t,root);
  const head=await request(port,'/large.html','HEAD');
  assert.equal(head.body,'');assert.equal(Number(head.headers['content-length']),value.length);
  const response=await fetch('http://127.0.0.1:'+port+'/large.html');
  await response.body.cancel();
  const missing=await fetch('http://127.0.0.1:'+port+'/missing.html',{headers:{'sec-fetch-dest':'iframe'}});
  assert.equal(missing.status,404);
  assert.equal(missing.headers.get('server-timing'),'planhub-document;desc="404"');
  await missing.text();
  const next=await request(port,'/large.html');
  assert.equal(next.status,200);assert.ok(next.body===value);
});

test('draining rejects new traffic, preserves accepted responses, and bounds a stuck request',async t=>{
  const {drainServer}=await import('../scripts/dev-server.mjs');
  for(const stalled of [false,true]){
    let accepted;
    const ready=new Promise(resolve=>{accepted=resolve;});
    const server=http.createServer((req,res)=>accepted(res));
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.close();server.closeAllConnections();});
    const port=server.address().port;
    const pending=request(port,'/save','POST').catch(error=>error);
    const res=await ready;
    let timeouts=0;
    const finished=drainServer(server,{timeoutMs:stalled?100:3000,onTimeout:()=>timeouts++});
    assert.equal(drainServer(server),finished);
    assert.equal(server.listening,false);
    if(!stalled)res.end('saved');
    await finished;
    if(stalled)assert.ok((await pending) instanceof Error);
    else assert.equal((await pending).body,'saved');
    assert.equal(timeouts,stalled?1:0);
  }
});
