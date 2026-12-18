import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {stopPortal} from '../scripts/portal-instance.mjs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdtemp,mkdir,readFile,writeFile,realpath,rm} from 'node:fs/promises';
import os from 'node:os';
import {runPreview,previewOptions} from '../scripts/dev-sop.mjs';
import {readServicePorts} from '../scripts/service-ports.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
test('the default SOP and portal ports come from the shared registry',()=>{
  const ports=readServicePorts(root);
  assert.equal(previewOptions([]).backendPort,ports.applications.sop);
  assert.equal(previewOptions([]).port,ports.portal);
  assert.equal(previewOptions(['--backend-port','19876']).backendPort,19876);
});

test('preview defaults follow registry changes and explicit flags take precedence',async t=>{
  const temporary=await mkdtemp(path.join(os.tmpdir(),'planhub-preview-ports-'));
  t.after(async()=>{
    const resolved=await realpath(temporary);
    assert.equal(path.dirname(resolved),await realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('planhub-preview-ports-'));
    await rm(resolved,{recursive:true,force:true});
  });
  assert.equal(previewOptions([],{root:temporary}).backendPort,readServicePorts(root).applications.sop);
  await mkdir(path.join(temporary,'integration'));
  for(const sop of [18876,18877]) {
    await writeFile(path.join(temporary,'integration/ports.json'),JSON.stringify({schemaVersion:1,portal:14173,applications:{sop}}));
    const options=previewOptions([],{root:temporary});
    assert.equal(options.port,14173);assert.equal(options.backendPort,sop);
  }
  const explicit=previewOptions(['--port','24173','--backend-port','28876'],{root:temporary});
  assert.equal(explicit.port,24173);assert.equal(explicit.backendPort,28876);
});
async function listener() {
  const server=net.createServer();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return server;
}
async function close(server){await new Promise(resolve=>server.close(resolve));}

test('occupied portal or SOP ports fail before snapshot reads or Python startup',async()=>{
  const occupied=await listener();
  const available=await listener();
  const busy=occupied.address().port,free=available.address().port;
  await close(available);
  try {
    for(const [port,backend] of [[busy,free],[free,busy]]) {
      const result=spawnSync(process.execPath,[path.join(root,'scripts','dev-sop.mjs'),
        '--port',String(port),'--backend-port',String(backend),
        '--snapshot','--seed-from',path.join(root,'runtime','nonexistent-preflight-seed')],
      {cwd:root,encoding:'utf8',timeout:5000});
      assert.equal(result.error,undefined);
      assert.equal(result.status,1);
      assert.match(result.stderr,new RegExp(`端口 ${busy} 已被占用`));
      assert.match(result.stderr,/npm run dev/);
      assert.doesNotMatch(result.stdout,/SOP计划工作台已就绪|SOP 门户预览/);
      assert.doesNotMatch(result.stderr,/ENOENT|sales\.json/);
    }
  } finally {await close(occupied);}
});

test('a missing SOP leaves the workspace and a separately mounted page available',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'planhub-degraded-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const dir of ['portal','integration','report'])await mkdir(path.join(root,dir));
  await writeFile(path.join(root,'portal/index.html'),'workspace');
  await writeFile(path.join(root,'report/index.html'),'report');
  await writeFile(path.join(root,'integration/apps.json'),JSON.stringify({applications:{
    report:{type:'static',root:'report',entry:'index.html',publicPaths:['index.html']}
  }}));
  const allocated=await Promise.all([listener(),listener()]);
  const [port,backend]=allocated.map(server=>server.address().port);
  await Promise.all(allocated.map(close));
  const server=await runPreview(['--port',String(port),'--backend-port',String(backend),'--sop-source','absent'],{root});
  t.after(()=>close(server));
  const origin='http://127.0.0.1:'+port;
  assert.equal(await fetch(origin).then(r=>r.text()),'workspace');
  assert.equal(await fetch(origin+'/report/').then(r=>r.text()),'report');
  assert.equal((await fetch(origin+'/sop/')).status,503);
  assert.deepEqual((await fetch(origin+'/api/portal/health').then(r=>r.json())).unavailableApps,['sop']);
  assert.match(server.startupWarnings.join(' '),/absent/);
});

// Run only test-owned HTTP fixtures. No sibling SOP source or persistent data.
async function fixturePortal(t,apps,options={}){
  const root=await mkdtemp(path.join(os.tmpdir(),'planhub-lifecycle-'));
  const allocated=await Promise.all([listener(),listener()]);
  const [port,backend]=allocated.map(server=>server.address().port);
  await Promise.all(allocated.map(close));
  const args=['--port',String(port),'--backend-port',String(backend)];
  let server;
  t.after(async()=>{
    if(server?.listening)await stopPortal(root,port);
    const resolved=await realpath(root);
    assert.equal(path.dirname(resolved),await realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('planhub-lifecycle-'));
    await rm(resolved,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  for(const dir of ['portal/config','integration'])await mkdir(path.join(root,dir),{recursive:true});
  const entries=Object.keys(apps).map(id=>({id,name:id,enabled:true,status:'ready',url:'/'+id+'/'}));
  await writeFile(path.join(root,'portal/config/apps.json'),JSON.stringify({platform:{name:'Fixture',defaultApp:'home'},groups:[{id:'reports',name:'Reports',apps:[...entries,{id:'sop',enabled:false}]}]}));
  await writeFile(path.join(root,'integration/apps.json'),JSON.stringify({applications:apps,dataRoot:'./data'}));
  const config={root,...options,env:{PLANHUB_DATA_ROOT:'./data'}};
  server=await runPreview(args,config);
  return {root,server,port,origin:'http://127.0.0.1:'+port,reuse:()=>runPreview(args,config)};
}

async function external(t,respond){
  const upstream=http.createServer(respond);
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  t.after(()=>{upstream.closeAllConnections();return close(upstream);});
  return {type:'proxy',target:'http://127.0.0.1:'+upstream.address().port,stripPrefix:true,rootRoutes:[],
    healthPath:'/health',healthKeys:['id'],healthExpected:{id:'fixture'},start:null};
}

test('local-debug can edit development grants, lose and recover app access without changing release permissions',async t=>{
  const app=await external(t,(req,res)=>res.end(req.url==='/health'?'{"id":"fixture"}':'ready'));
  const {root,origin}=await fixturePortal(t,{external:app});
  const endpoint=origin+'/api/planhub/access';
  const registry=async()=>{
    const response=await fetch(origin+'/config/apps.json');
    assert.equal(response.status,200);
    const {platform,groups}=await response.json();
    assert.equal(platform.canManageAccess,true);
    assert.ok(platform.accessScope);
    return groups.flatMap(group=>group.apps.map(app=>app.id));
  };
  const list=async()=>{
    const response=await fetch(endpoint);
    assert.equal(response.status,200);
    const data=await response.json();
    assert.deepEqual(data.admins,['local-debug']);
    assert.deepEqual(data.apps.map(app=>app.id),['home','external']);
    return data;
  };
  const save=(revision,members,source=origin)=>fetch(endpoint,{
    method:'PUT',headers:{Origin:source,'Content-Type':'application/json'},
    body:JSON.stringify({revision,members})
  });

  assert.deepEqual(await registry(),['external']);
  assert.equal((await fetch(origin+'/external/')).status,200);
  const initial=await list();
  assert.equal(initial.protectedAdmin,'local-debug');
  const replaceAdmins=admins=>fetch(endpoint,{
    method:'PUT',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({revision:initial.revision,members:initial.members,admins})
  });
  assert.equal((await replaceAdmins(['another'])).status,400);
  assert.equal((await list()).revision,initial.revision);
  const debug={account:'local-debug',apps:['home','external']};
  const other={account:'DEPT\\member',apps:['external']};
  assert.deepEqual(initial.members,[debug]);
  const untrusted=await new Promise((resolve,reject)=>{
    http.get(endpoint,{headers:{Host:'other.example.invalid'}},res=>{
      res.resume();
      resolve(res.statusCode);
    }).on('error',reject);
  });
  assert.ok([400,403].includes(untrusted));
  assert.equal((await save(initial.revision,[],'https://other.example.invalid')).status,403);
  assert.equal((await save(initial.revision,[other])).status,200);
  assert.deepEqual(await registry(),[]);
  const denied=await fetch(origin+'/external/');
  assert.equal(denied.status,403);
  assert.equal(denied.headers.get('PlanHub-Access-Denied'),'1');
  const restricted=await list();
  assert.deepEqual(restricted.members,[other]);
  const directory=path.join(root,'data','database','planhub');
  const stored=JSON.parse(await readFile(path.join(directory,'access.local.json'),'utf8'));
  assert.deepEqual(stored.members,[other]);
  assert.equal((await save(restricted.revision,[debug,other])).status,200);
  assert.deepEqual(await registry(),['external']);
  assert.equal((await fetch(origin+'/external/')).status,200);
  assert.deepEqual((await list()).members,[debug,other]);
  await assert.rejects(readFile(path.join(directory,'access.json')),{code:'ENOENT'});
});

test('external identity is checked again after initial failure and a disabled SOP has no startup or reuse dependency',{timeout:15000},async t=>{
  let identity='wrong',forwarded=0;
  const app=await external(t,(req,res)=>{
    if(req.url==='/health')return res.end(JSON.stringify({id:identity}));
    forwarded++;
    res.end('ready');
  });
  const f=await fixturePortal(t,{external:app});
  assert.deepEqual(f.server.unavailableAppIds(),['external']);
  assert.equal((await fetch(f.origin+'/sop/')).status,404);
  identity='fixture';
  assert.equal(await fetch(f.origin+'/external/').then(r=>r.text()),'ready');
  assert.deepEqual(f.server.unavailableAppIds(),[]);
  assert.equal(await f.reuse(),null);
  identity='wrong';
  assert.equal((await fetch(f.origin+'/external/save',{method:'POST',body:'test'})).status,503);
  assert.equal(forwarded,1);
  assert.deepEqual(f.server.unavailableAppIds(),['external']);
});

test('a development stop closes the listener first and lets accepted saves and downloads finish',{timeout:15000},async t=>{
  const requests=[];
  let markBoth;
  const accepted=new Promise(resolve=>{markBoth=resolve;});
  const app=await external(t,(req,res)=>{
    if(req.url==='/health')return res.end('{"id":"fixture"}');
    requests.push(res);
    if(requests.length===2)markBoth();
  });
  const f=await fixturePortal(t,{external:app},{drainTimeoutMs:5000});
  const origin=f.origin+'/external/';
  const saves=Promise.all([fetch(origin+'save',{method:'POST',body:'test'}),fetch(origin+'download')])
    .then(results=>Promise.all(results.map(r=>r.text())));
  saves.catch(()=>{});
  const timeout=AbortSignal.timeout(4000);
  await Promise.race([accepted,new Promise((_,reject)=>timeout.addEventListener('abort',()=>reject(Error('No accepted requests'))))]);
  const stopping=stopPortal(f.root,f.port);
  try{
    while(f.server.listening){timeout.throwIfAborted();await delay(20);}
    await assert.rejects(fetch(origin,{signal:AbortSignal.timeout(1000)}));
    for(const response of requests)response.end('complete');
    assert.deepEqual(await saves,['complete','complete']);
  }finally{
    for(const response of requests)response.end();
    await stopping;
  }
  assert.equal(await fetch(app.target+'/health').then(r=>r.status),200);
});

test('the stop command reports interrupted saves instead of acknowledging a clean shutdown',{timeout:12000},async t=>{
  let confirm;
  const accepted=new Promise(resolve=>{confirm=resolve;});
  const app=await external(t,(req,res)=>{
    if(req.url==='/health')return res.end('{"id":"fixture"}');
    confirm();
  });
  const f=await fixturePortal(t,{external:app},{drainTimeoutMs:200});
  const save=fetch(f.origin+'/external/save',{method:'POST',body:'test',signal:AbortSignal.timeout(5000)}).catch(e=>e);
  await accepted;
  await assert.rejects(stopPortal(f.root,f.port),/重试前请核对保存结果/);
  assert.ok((await save) instanceof Error);
  assert.equal(f.server.listening,false);
});
