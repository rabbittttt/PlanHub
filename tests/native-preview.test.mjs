import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {EventEmitter} from 'node:events';
import http from 'node:http';
import crypto from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {writeVehicleRules} from './vehicle-rule-fixture.mjs';
import {access,mkdtemp,mkdir,writeFile,readFile,rm,readdir,unlink,cp,realpath,symlink} from 'node:fs/promises';

// Keep fixture sockets off the user's fixed 4173 portal port. Exercise the same
// launcher in a private temporary code copy, changing only its one exported
// public-port constant; production code keeps its strict 4173 rule.
const harness=await mkdtemp(path.join(os.tmpdir(),'planhub-native-code-'));
after(()=>removeTemporary(harness,'planhub-native-code-'));
const sourceScripts=fileURLToPath(new URL('../scripts/',import.meta.url)),harnessPort=await unusedPort();
for(const name of await readdir(sourceScripts))if(name.endsWith('.mjs'))await cp(path.join(sourceScripts,name),path.join(harness,name));
const gatewayFile=path.join(harness,'local-preview-gateway.mjs'),gatewaySource=await readFile(gatewayFile,'utf8');
assert.match(gatewaySource,/export const LOCAL_PREVIEW_PORT=4173;/);
await writeFile(gatewayFile,gatewaySource.replace('export const LOCAL_PREVIEW_PORT=4173;','export const LOCAL_PREVIEW_PORT='+harnessPort+';'));
const fromHarness=name=>import(pathToFileURL(path.join(harness,name)).href);
const {checkRulesDatabase,loadNativePlan,runNativePreview,startNativePreview,switchNativePreview,stopNativePreview,freePreviewPort}=await fromHarness('native-preview.mjs');
const {spawnService}=await fromHarness('service-process.mjs');
const {createPortalInstance,registerPortal,unregisterPortal,probePortal,workspaceId,requestPortalUpdate}=await fromHarness('portal-instance.mjs');
const {createServer}=await fromHarness('dev-server.mjs');
const {runtimeContract}=await fromHarness('delivery-validation.mjs');
const {LOCAL_PREVIEW_PORT:PORT,LOCAL_PREVIEW_ORIGIN:ORIGIN}=await fromHarness('local-preview-gateway.mjs');
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const put=async(file,value)=>{await mkdir(path.dirname(file),{recursive:true});await writeFile(file,typeof value==='string'?value:JSON.stringify(value));};
const readJson=async file=>JSON.parse(await readFile(file,'utf8'));
async function hashFiles(root){
  const files={};
  async function visit(directory){for(const entry of await readdir(directory,{withFileTypes:true})){const filename=path.join(directory,entry.name);if(entry.isDirectory())await visit(filename);else files[path.relative(root,filename).split(path.sep).join('/')]=sha(await readFile(filename));}}
  await visit(root);return files;
}
async function release(root,id,files,type='static'){
  const items=[];for(const [name,value]of Object.entries(files)){await put(path.join(root,'releases',id,'payload',name),value);items.push({path:name,bytes:Buffer.byteLength(value),sha256:sha(value)});}
  await put(path.join(root,'releases',id,'app-release.json'),{schemaVersion:1,appId:id,version:'fixture-v1',type,basePath:'/'+id+'/',entryPoint:type==='static'?'index.html':'server.py',sourceRevision:'fixture',dataMode:type==='static'?'stateless':'external',healthPath:type==='static'?'/':'/healthz',files:items});
}
async function listen(server,port=0){await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});return server.address().port;}
async function close(server){if(server?.listening){server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}}
async function browserOrigin(root){
  const {debugPort}=await readJson(path.join(root,'native-ports.json'));
  assert.ok(debugPort>1023&&debugPort!==PORT);
  return 'http://127.0.0.1:'+debugPort;
}
async function unusedPort(){const server=net.createServer(),port=await listen(server);await close(server);return port;}
async function removeTemporary(directory,prefix){
  const resolved=await realpath(directory),temporary=await realpath(os.tmpdir());
  assert.equal(path.dirname(resolved),temporary);assert.ok(path.basename(resolved).startsWith(prefix));
  await rm(resolved,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
async function fixture(t,{dynamic=true,staticChild=false}={}){
  const root=await mkdtemp(path.join(os.tmpdir(),'planhub-native-test-'));
  const packageRoot=path.join(root,'delivery'),runtimeRoot=path.join(root,'planhub-preview','snapshot-'+'a'.repeat(32));let port=await unusedPort();
  t.after(async()=>{
    const identity=await probePortal(PORT);
    // after() hooks run in registration order. Stop the owned direct or
    // snapshot worker before removing its working directory and control file.
    for(const candidate of [runtimeRoot,path.join(root,'planhub-runtime')]){
      if(identity&&identity.workspaceId===await workspaceId(candidate))await stopNativePreview(candidate);
    }
    await removeTemporary(root,'planhub-native-test-');
  });
  while(port===PORT)port=await unusedPort();
  const bindings={planhub:{type:'static',port:4173,healthPath:'/'}},apps=[];
  if(dynamic){bindings['vehicle-config']={type:'service',sharedDataDirectory:'车型配置',port,healthPath:'/healthz',healthExpected:{ok:true,app:'vehicle-config'},arguments:['-B','{payload}/server.py','--port','{port}','--data-dir','{data}'],environment:{}};apps.push({id:'vehicle-config',enabled:true});}
  if(staticChild){bindings.leads={type:'static',port,healthPath:'/',stripPrefix:true};apps.push({id:'leads',enabled:true});}
  await release(packageRoot,'planhub',{'index.html':'<title>Fixture portal</title><!--planhub-hima-->','config/apps.json':JSON.stringify({groups:[{apps}]})});
  if(dynamic)await release(packageRoot,'vehicle-config',{'server.py':'# Immutable fixture, never executed by tests.\n','requirements.txt':''},'service');
  if(staticChild)await release(packageRoot,'leads',{'index.html':'Fixture static application'});
  await put(path.join(packageRoot,'bindings.json'),bindings);
  for(const file of ['runtime/node/node.exe','runtime/python/python.exe','launcher/native-preview.mjs','deploy.ps1','compose.json','build-docker.ps1'])await put(path.join(packageRoot,file),'fixture only');
  const applications=['planhub',...apps.map(app=>app.id)],versions=Object.fromEntries(applications.map(id=>[id,'fixture-v1']));
  const manifest={schemaVersion:2,platform:'windows/amd64+linux/amd64',complete:true,contractHash:sha(JSON.stringify(runtimeContract(bindings))),applications,versions,files:await hashFiles(packageRoot)};
  await put(path.join(packageRoot,'delivery.json'),manifest);
  const config={schemaVersion:1,publicOrigin:ORIGIN,listenAddress:'127.0.0.1',port:PORT,proxySecret:'a'.repeat(64),sopSecret:'b'.repeat(64),vehicleSecret:'c'.repeat(64),sharedDirectory:'shared',quicklookSourceBase:'shared',preview:{schemaVersion:1,user:'DEPT\\fixture-user',sourceDirectory:path.join(root,'planhub-runtime'),createdAt:new Date().toISOString()}};
  await put(path.join(runtimeRoot,'config.json'),config);await mkdir(config.preview.sourceDirectory,{recursive:true});
  const fake=path.join(root,'fixture-service.mjs');
  await put(fake,"import http from 'node:http';const port=Number(process.argv[2]);const server=http.createServer((req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(req.url==='/healthz'?{ok:true,app:'vehicle-config'}:{user:req.headers['x-config-user'],secret:req.headers['x-config-proxy-key']}));});server.listen(port,'127.0.0.1');");
  return {root,packageRoot,runtimeRoot,port,config,manifest,fake};
}
function fixtureSpawner(f,seen=[]){
  return (command,args,options)=>{
    const port=Number(args[args.indexOf('--port')+1]),child=spawnService(process.execPath,[f.fake,String(port)],options);seen.push({command,args,options,port,pid:child.pid});return child;
  };
}

test('direct local services read changing shared files and preserve external configuration and data',async t=>{
  const f=await fixture(t);f.runtimeRoot=path.join(f.root,'planhub-runtime');
  await stopOnExit(t,f);
  const source={...f.config,publicOrigin:'https://company.example.invalid'};delete source.preview;
  await put(path.join(f.runtimeRoot,'config.json'),source);
  const before=await readFile(path.join(f.runtimeRoot,'config.json'));
  const derived={...source,publicOrigin:ORIGIN,preview:{...f.config.preview,mode:'direct',sourceConfigHash:sha(before).toUpperCase()}};
  await put(path.join(f.runtimeRoot,'native-preview.json'),derived);
  const input=path.join(f.runtimeRoot,'shared/input.txt'),saved=path.join(f.runtimeRoot,'shared/车型配置/saved.txt');
  await put(input,'before');await put(saved,'persistent');
  const plan=await loadNativePlan(f.packageRoot,f.runtimeRoot);
  await put(f.fake,"import http from 'node:http';import fs from 'node:fs';http.createServer((req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(req.url==='/healthz'?{ok:true,app:'vehicle-config'}:{value:fs.readFileSync(process.argv[3],'utf8')}));}).listen(Number(process.argv[2]),'127.0.0.1');");
  await runNativePreview(plan,{startService:(command,args,options)=>{
    assert.ok(args.includes(path.join(f.runtimeRoot,'shared/车型配置')));
    return spawnService(process.execPath,[f.fake,args[args.indexOf('--port')+1],input],options);
  },serviceTimeoutMs:5000});
  assert.equal((await (await fetch(await browserOrigin(f.runtimeRoot)+'/vehicle-config/input')).json()).value,'before');
  await put(input,'after');
  assert.equal((await (await fetch(await browserOrigin(f.runtimeRoot)+'/vehicle-config/input')).json()).value,'after');
  await stopNativePreview(f.runtimeRoot);
  assert.deepEqual(await readFile(path.join(f.runtimeRoot,'config.json')),before);
  assert.equal(await readFile(saved,'utf8'),'persistent');
  await put(path.join(f.runtimeRoot,'deployment-active.json'),{mayBeRunning:true});
  await assert.rejects(loadNativePlan(f.packageRoot,f.runtimeRoot),/Stop Docker/);
  await put(path.join(f.runtimeRoot,'deployment-active.json'),{mayBeRunning:false});
  await put(path.join(f.runtimeRoot,'config.json'),{...source,sharedDirectory:'changed'});
  await assert.rejects(loadNativePlan(f.packageRoot,f.runtimeRoot),/configuration changed/);
});
async function stopOnExit(t,f){t.after(async()=>{const identity=await probePortal(PORT);if(identity&&identity.workspaceId===await workspaceId(f.runtimeRoot))await stopNativePreview(f.runtimeRoot);});}

test('direct switch keeps an active delivery through validation and confirms the replacement before returning',async t=>{
  const f=await fixture(t,{dynamic:false}),live=path.join(f.root,'planhub-runtime');
  await stopOnExit(t,{runtimeRoot:live});
  const source={...f.config,publicOrigin:'https://planhub.example.org'};delete source.preview;
  await put(path.join(live,'config.json'),source);
  const input=path.join(live,'shared','preserved.txt');await put(input,'shared input');
  const launch=packageRoot=>switchNativePreview(packageRoot,live,'DEPT\\user',{settleMs:100,timeoutMs:10000});
  const old=await launch(f.packageRoot);
  assert.equal((await readJson(path.join(live,'native-direct.json'))).switchSeconds,undefined);
  assert.equal((await launch(f.packageRoot)).instanceId,old.instanceId);
  const settingsBefore=await readFile(path.join(live,'native-preview.json'));
  const newer=path.join(f.root,'planhub-next');
  await cp(f.packageRoot,newer,{recursive:true});
  await put(path.join(newer,'releases/planhub/payload/index.html'),'new home');
  await assert.rejects(launch(newer),/damaged/);
  assert.equal((await probePortal(PORT)).instanceId,old.instanceId);
  assert.match(await (await fetch(await browserOrigin(live))).text(),/Fixture portal/);
  assert.deepEqual(await readFile(path.join(live,'native-preview.json')),settingsBefore);
  const releaseFile=path.join(newer,'releases/planhub/app-release.json'),releaseInfo=await readJson(releaseFile);
  releaseInfo.version='fixture-v2';
  Object.assign(releaseInfo.files.find(item=>item.path==='index.html'),{sha256:sha('new home'),bytes:8});
  await put(releaseFile,releaseInfo);
  const files=await hashFiles(newer);delete files['delivery.json'];
  await put(path.join(newer,'delivery.json'),{...f.manifest,versions:{planhub:'fixture-v2'},files});
  const next=await launch(newer);
  assert.notEqual(next.instanceId,old.instanceId);
  assert.equal(await (await fetch(await browserOrigin(live))).text(),'new home');
  const receipt=await readJson(path.join(live,'native-direct.json'));
  assert.ok(receipt.switchSeconds>0);
  await launch(newer);
  const reconfirmed=await readJson(path.join(live,'native-direct.json'));
  assert.equal(reconfirmed.switchSeconds,receipt.switchSeconds);
  assert.equal(receipt.packageDirectory,newer);assert.equal(receipt.instanceId,next.instanceId);
  assert.equal(receipt.versions.planhub,'fixture-v2');assert.equal(receipt.mayBeRunning,true);
  assert.equal(await readFile(input,'utf8'),'shared input');assert.deepEqual(await readJson(path.join(live,'config.json')),source);
  // Force the next worker to miss its readiness deadline after the old
  // worker has actually stopped. Docker must still see a conservative marker.
  await assert.rejects(switchNativePreview(f.packageRoot,live,'DEPT\\user',{timeoutMs:1}),/startup timed out/);
  const interrupted=await readJson(path.join(live,'native-direct.json'));
  assert.equal(interrupted.mayBeRunning,true);assert.equal(interrupted.confirmedAt,undefined);
  assert.equal(interrupted.pendingPackage,f.packageRoot);
  assert.deepEqual(interrupted.lastConfirmed,reconfirmed);
  const retried=await launch(newer);assert.notEqual(retried.instanceId,next.instanceId);
  await stopNativePreview(live);
  const foreign=http.createServer((_req,res)=>res.end('not this workbench'));
  await listen(foreign,PORT);
  try{
    await assert.rejects(launch(newer),/unavailable/);
    assert.equal(await(await fetch(ORIGIN)).text(),'not this workbench');
    assert.equal((await readJson(path.join(live,'native-direct.json'))).instanceId,retried.instanceId);
  }finally{await close(foreign);}
});

test('direct switch verifies the selected rules database before releasing the previous instance',async t=>{
  const f=await fixture(t,{dynamic:false}),live=path.join(f.root,'planhub-runtime');
  await stopOnExit(t,{runtimeRoot:live});
  const source={...f.config,publicOrigin:'https://planhub.example.org',databaseDirectory:'previous'};
  delete source.preview;
  await put(path.join(live,'config.json'),source);
  await mkdir(path.join(live,'shared'));
  const launch=root=>switchNativePreview(root,live,'DEPT\\user',{settleMs:100,timeoutMs:15000});
  await launch(f.packageRoot);
  const before=await probePortal(PORT);
  const records=['native-preview.json','native-direct.json','native-ports.json'];
  const readRecords=()=>Promise.all(records.map(name=>readFile(path.join(live,name))));
  const original=await readRecords();
  const candidate=path.join(f.root,'planhub-new');
  await cp(f.packageRoot,candidate,{recursive:true});
  await release(candidate,'planhub',{'index.html':'new','config/apps.json':JSON.stringify({groups:[{apps:[{id:'sop',enabled:true}]}]})});
  await release(candidate,'sop',{'server.py':'# unused','requirements.txt':''},'service');
  const bindings=await readJson(path.join(candidate,'bindings.json'));
  bindings.sop={type:'service',port:f.port,healthPath:'/sop/healthz',arguments:['-B','{payload}/server.py','--port','{port}']};
  await put(path.join(candidate,'bindings.json'),bindings);
  const files=await hashFiles(candidate);delete files['delivery.json'];
  await put(path.join(candidate,'delivery.json'),{...f.manifest,files,contractHash:sha(JSON.stringify(runtimeContract(bindings))),
    versions:{...f.manifest.versions,sop:'fixture-v1'},applications:['planhub','sop']});
  const db=directory=>path.join(live,directory,'vehicle-config/rules/rules.sqlite3');
  await mkdir(path.dirname(db('previous')),{recursive:true});
  writeVehicleRules(db('previous'));
  await checkRulesDatabase(db('previous'));
  await mkdir(db('directory'),{recursive:true});
  await put(db('damaged'),'not a database');
  for(const databaseDirectory of ['missing','directory','damaged']){
    await put(path.join(live,'config.json'),{...source,databaseDirectory});
    await assert.rejects(launch(candidate),error=>error.message.includes('车型规则库')&&error.message.includes(db(databaseDirectory)));
    const current=await probePortal(PORT);
    assert.equal(current.pid,before.pid);assert.equal(current.instanceId,before.instanceId);
    assert.deepEqual(await readRecords(),original);
    assert.match(await (await fetch(await browserOrigin(live))).text(),/Fixture portal/);
  }
  await assert.rejects(access(db('missing')),{code:'ENOENT'});
  await stopNativePreview(live);
});

test('shutdown tolerates temporary owner-file denial but rejects persistent denial',async t=>{
  for(const persistent of [false,true]){
    const f=await fixture(t,{dynamic:false});
    await runNativePreview(await loadNativePlan(f.packageRoot,f.runtimeRoot));
    let denied=0;
    const stopped=stopNativePreview(f.runtimeRoot,{checkOwnerFile:async filename=>{
      assert.equal(filename,path.join(f.runtimeRoot,'native-owner.json'));
      if(persistent||denied===0){
        denied++;
        throw Object.assign(new Error('owner record access denied'),{code:persistent?'EACCES':'EPERM'});
      }
      await access(filename);
    }});
    if(persistent){
      await assert.rejects(stopped,{code:'EACCES'});
      assert.ok(denied>1);
    }else{
      await stopped;
      assert.equal(denied,1);
      await assert.rejects(access(path.join(f.runtimeRoot,'native-owner.json')),{code:'ENOENT'});
    }
  }
});

test('an accepted save finishes before authenticated preview shutdown releases the data',async t=>{
  const f=await fixture(t);await stopOnExit(t,f);
  const plan=await loadNativePlan(f.packageRoot,f.runtimeRoot);
  const gate=path.join(f.runtimeRoot,'fixture-release-save'),saved=path.join(f.runtimeRoot,'fixture-saved');
  const service=`import fs from 'node:fs';import http from 'node:http';
    const [port,gate,saved]=process.argv.slice(2);
    http.createServer((req,res)=>{
      if(req.url==='/healthz'){res.end(JSON.stringify({ok:true,app:'vehicle-config'}));return;}
      req.resume();res.write('accepted ');
      const timer=setInterval(()=>{if(fs.existsSync(gate)){clearInterval(timer);fs.writeFileSync(saved,'completed');res.end('saved');}},10);
    }).listen(Number(port),'127.0.0.1');`;
  await put(f.fake,service);
  await runNativePreview(plan,{startService:(_command,args,options)=>spawnService(process.execPath,
    [f.fake,args[args.indexOf('--port')+1],gate,saved],options),serviceTimeoutMs:5000});
  const save=await fetch(ORIGIN+'/vehicle-config/save',{method:'POST',body:'draft'});
  const completion=save.text(),stopped=stopNativePreview(f.runtimeRoot);
  try{
    for(let attempt=0;attempt<100&&await probePortal(PORT);attempt++)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(await probePortal(PORT),null);
    await assert.rejects(readFile(saved),/ENOENT/);
    assert.ok((await readJson(path.join(f.runtimeRoot,'native-owner.json'))).lease);
  }finally{await put(gate,'finish');}
  assert.equal(await completion,'accepted saved');await stopped;
  assert.equal(await readFile(saved,'utf8'),'completed');
  await assert.rejects(readFile(path.join(f.runtimeRoot,'native-owner.json')),/ENOENT/);
});

test('a backend that stops passing health checks when the gateway opens prevents a readiness confirmation',async t=>{
  const f=await fixture(t),plan=await loadNativePlan(f.packageRoot,f.runtimeRoot);
  await stopOnExit(t,f);
  await put(f.fake,`import http from 'node:http';
    let calls=0;
    const server=http.createServer((_req,res)=>res.end(JSON.stringify({ok:++calls===1,app:'vehicle-config'})));
    server.listen(Number(process.argv[2]),'127.0.0.1');`);
  await assert.rejects(runNativePreview(plan,{startService:fixtureSpawner(f),serviceTimeoutMs:5000}),/health identity mismatch/);
  assert.equal(await probePortal(PORT),null);
  await freePreviewPort(f.port);
  await assert.rejects(readFile(path.join(f.runtimeRoot,'native-owner.json')),/ENOENT/);
});

test('native preview uses the registered child default port without a separate preview preference',async t=>{
  const f=await fixture(t),plan=await loadNativePlan(f.packageRoot,f.runtimeRoot),seen=[];
  await stopOnExit(t,f);const configBefore=await readFile(path.join(f.runtimeRoot,'config.json')),bindingsBefore=await readFile(path.join(f.packageRoot,'bindings.json'));
  const server=await runNativePreview(plan,{startService:fixtureSpawner(f,seen),serviceTimeoutMs:5000});
  assert.equal(server.address().address,'127.0.0.1');assert.equal(server.address().port,PORT);
  assert.equal(seen[0].port,f.port);assert.equal(plan.bindings['vehicle-config'].port,f.port);
  assert.equal(seen[0].command,path.join(f.packageRoot,'runtime/python/python.exe'));
  assert.ok(seen[0].args.map(value=>path.normalize(value)).includes(path.join(f.packageRoot,'releases/vehicle-config/payload/server.py')));
  assert.equal(seen[0].args[1],'-c');assert.match(seen[0].args[2],/sys\.path\.insert/);
  assert.ok(seen[0].args.includes(path.join(f.runtimeRoot,'shared/车型配置')));
  assert.equal(seen[0].options.env.VEHICLE_CONFIG_PROXY_SECRET,f.config.vehicleSecret);
  assert.equal(seen[0].options.env.PLANHUB_PYTHON_APP_ROOT,path.join(f.packageRoot,'releases/vehicle-config/payload'));
  assert.equal(seen[0].options.env.PATH.split(path.delimiter)[0],path.join(f.packageRoot,'runtime/node'));
  assert.equal(seen[0].options.env.VIRTUAL_ENV,undefined);
  const result=await fetch(ORIGIN+'/vehicle-config/identity',{headers:{'X-PlanHub-User':'FORGED\\user','X-Config-Proxy-Key':'forged'}});
  assert.deepEqual(await result.json(),{user:'DEPT\\fixture-user',secret:f.config.vehicleSecret});
  const identity=await probePortal(PORT),record=await readJson(path.join(f.runtimeRoot,'native-ports.json')),owner=await readJson(path.join(f.runtimeRoot,'native-owner.json'));
  assert.equal(identity.pid,process.pid);assert.equal(record.instanceId,identity.instanceId);assert.equal(record.pid,identity.pid);assert.equal(record.lease,owner.lease);
  assert.deepEqual(record.ports,{'vehicle-config':f.port});
  assert.deepEqual(record.processes,{'vehicle-config':seen[0].pid});
  assert.equal(await runNativePreview(plan,{startService(){throw new Error('Reused preview must not start another child');}}),null);
  await stopNativePreview(f.runtimeRoot);
  await freePreviewPort(f.port);await freePreviewPort(PORT);
  await assert.rejects(readFile(path.join(f.runtimeRoot,'native-ports.json')),/ENOENT/);
  assert.deepEqual(await readFile(path.join(f.runtimeRoot,'config.json')),configBefore);assert.deepEqual(await readFile(path.join(f.packageRoot,'bindings.json')),bindingsBefore);
});

test('an occupied preferred backend port automatically falls back without using or stopping its owner',async t=>{
  const f=await fixture(t),plan=await loadNativePlan(f.packageRoot,f.runtimeRoot);let foreignRequests=0;
  const foreign=http.createServer((_request,response)=>{foreignRequests++;response.end('foreign program');});
  await listen(foreign,f.port);t.after(()=>close(foreign));await stopOnExit(t,f);
  const seen=[];await runNativePreview(plan,{startService:fixtureSpawner(f,seen),serviceTimeoutMs:5000});
  assert.notEqual(seen[0].port,f.port);assert.equal(foreignRequests,0);
  assert.equal((await fetch(ORIGIN+'/vehicle-config/identity')).status,200);
  assert.equal((await readJson(path.join(f.runtimeRoot,'native-ports.json'))).ports['vehicle-config'],seen[0].port);
  await stopNativePreview(f.runtimeRoot);await freePreviewPort(seen[0].port);
  assert.equal(foreign.listening,true);assert.equal(await (await fetch('http://127.0.0.1:'+f.port)).text(),'foreign program');
});

test('an occupied public portal port remains an error and no backend is started',async t=>{
  const f=await fixture(t),plan=await loadNativePlan(f.packageRoot,f.runtimeRoot),foreign=http.createServer((_request,response)=>response.end('foreign'));
  await listen(foreign,PORT);t.after(()=>close(foreign));let starts=0;
  await assert.rejects(runNativePreview(plan,{startService(){starts++;}}),/unavailable \(EADDRINUSE\)/);
  assert.equal(starts,0);assert.equal(foreign.listening,true);
  await assert.rejects(readFile(path.join(f.runtimeRoot,'native-owner.json')),/ENOENT/);
  await assert.rejects(readFile(path.join(f.runtimeRoot,'native-ports.json')),/ENOENT/);
});

test('release damage, incomplete app closure and arbitrary snapshot paths fail before service startup',async t=>{
  const f=await fixture(t);
  await assert.rejects(loadNativePlan(f.packageRoot,path.join(f.root,'formal-data')),/snapshot created/);
  await put(path.join(f.packageRoot,'releases/vehicle-config/payload/server.py'),'tampered');
  await assert.rejects(loadNativePlan(f.packageRoot,f.runtimeRoot),/damaged/);
  const g=await fixture(t);g.manifest.complete=false;await put(path.join(g.packageRoot,'delivery.json'),g.manifest);
  await assert.rejects(loadNativePlan(g.packageRoot,g.runtimeRoot),/complete current delivery/);
});

test('detached preview reuses the owned actual mapping after a preferred static port conflict',async t=>{
  const f=await fixture(t,{dynamic:false,staticChild:true}),foreign=http.createServer((_request,response)=>response.end('foreign'));
  await listen(foreign,f.port);t.after(()=>close(foreign));await stopOnExit(t,f);
  const first=await startNativePreview(f.packageRoot,f.runtimeRoot,{settleMs:100,timeoutMs:10000});
  assert.equal(first.reused,false);
  const identity=await probePortal(PORT);assert.notEqual(identity.pid,process.pid);
  const mapping=await readJson(path.join(f.runtimeRoot,'native-ports.json'));assert.notEqual(mapping.ports.leads,f.port);
  assert.equal(await (await fetch(ORIGIN+'/leads/')).text(),'Fixture static application');
  const again=await startNativePreview(f.packageRoot,f.runtimeRoot,{settleMs:100,timeoutMs:10000});assert.equal(again.reused,true);
  assert.deepEqual(await readJson(path.join(f.runtimeRoot,'native-ports.json')),mapping);
  mapping.instanceId=crypto.randomUUID();await put(path.join(f.runtimeRoot,'native-ports.json'),mapping);
  await assert.rejects(startNativePreview(f.packageRoot,f.runtimeRoot,{settleMs:100,timeoutMs:10000}),/port record does not match/);
  await stopNativePreview(f.runtimeRoot);await freePreviewPort(PORT);assert.equal(foreign.listening,true);
});

test('request timeout leaves services alone and a failed recovery only blocks its own route',async()=>{
  const {previewUpdates}=await fromHarness('preview-update.mjs');
  const calls=[],response=new EventEmitter();
  const current={releases:{a:'old',b:'old'}};
  const next={manifest:{applications:['a','b']},versions:{a:'new',b:'new'},releases:{a:'new',b:'new'}};
  const updates=previewUpdates({
    prepare:async()=>({current,next}),stopping:()=>false,drainMs:0,settleMs:0,
    replace:async(id,version)=>{calls.push([id,version]);if(id==='b')throw new Error('failed');},
    check:async()=>{},commit:()=>assert.fail('failed updates cannot commit')
  });
  const update=()=>updates.update({},()=>{});
  assert.ok(updates.acceptRequest('a',response));
  await assert.rejects(update(),/仍有请求未完成/);
  assert.deepEqual(calls,[]);
  response.emit('close');
  await assert.rejects(update(),/恢复失败/);
  assert.deepEqual(calls,[['a','new'],['b','new'],['b','old'],['a','old']]);
  assert.ok(updates.acceptRequest('a',response));
  assert.ok(!updates.acceptRequest('b',response));
  assert.ok(updates.acceptRequest('other',response));
});

test('live batch drains selected requests, preserves the other child PID and recovers the batch after failure',async t=>{
  const f=await fixture(t),live=path.join(f.root,'planhub-runtime'),full=path.join(f.root,'planhub-001');
  const marker=path.join(live,'native-direct.json'),ports=path.join(live,'native-ports.json');
  const source={...f.config,publicOrigin:'https://company.example.invalid'};delete source.preview;
  await put(path.join(live,'config.json'),source);
  await put(path.join(live,'native-preview.json'),{...f.config,preview:{...f.config.preview,mode:'direct',sourceConfigHash:sha(JSON.stringify(source)).toUpperCase()}});
  const ids=['leads','forecast','other'];
  const bindings={planhub:{type:'static',port:4173,healthPath:'/'}};
  for(const id of ids){
    let port;
    do{port=await unusedPort();}while(Object.values(bindings).some(item=>item.port===port)||port===PORT);
    bindings[id]={type:'service',port,healthPath:'/healthz',healthExpected:{ok:true,app:id},arguments:['-B','{payload}/server.py','--port','{port}']};
  }
  async function bundle(name,selected,complete=false){
    const directory=path.join(f.root,name);
    for(const file of ['launcher','deploy.ps1','compose.json','build-docker.ps1',...(complete?['runtime']:[])]){
      await cp(path.join(f.packageRoot,file),path.join(directory,file),{recursive:true});
    }
    await put(path.join(directory,'bindings.json'),bindings);
    if(complete)await release(directory,'planhub',{'index.html':'portal','config/apps.json':JSON.stringify({groups:[{apps:ids.map(id=>({id,enabled:true}))}]})});
    for(const id of selected){
      await release(directory,id,{'server.py':'# '+name,'requirements.txt':''},'service');
      const manifest=path.join(directory,'releases',id,'app-release.json');
      await put(manifest,{...await readJson(manifest),version:name});
    }
    const applications=complete?['planhub',...ids]:selected;
    await put(path.join(directory,'delivery.json'),{...f.manifest,complete,...(complete?{}:{selective:true,runtimeMode:'reuse'}),
      applications,contractHash:sha(JSON.stringify(runtimeContract(bindings))),files:await hashFiles(directory),
      versions:Object.fromEntries(applications.map(id=>[id,id==='planhub'?'fixture-v1':name]))});
    return directory;
  }
  await bundle('planhub-001',ids,true);
  const next=await bundle('planhub-002',['leads']),broken=await bundle('planhub-003',['leads','forecast']);
  const gate=path.join(live,'finish-save');
  await put(f.fake,`import http from 'node:http';import fs from 'node:fs';
    const [id,version,port,gate]=process.argv.slice(2);
    if(id==='forecast'&&version==='planhub-003')process.exit(9);
    http.createServer((req,res)=>{
      if(req.url==='/healthz')return res.end(JSON.stringify({ok:true,app:id}));
      if(req.url==='/save'){
        req.resume();res.write('saving');
        const timer=setInterval(()=>{if(fs.existsSync(gate)){clearInterval(timer);res.end(' done');}},10);
      }else res.end(version);
    }).listen(Number(port),'127.0.0.1');`);
  const plan=await loadNativePlan(full,live);
  const launched=[];
  const server=await runNativePreview(plan,{settleMs:100,serviceTimeoutMs:5000,startService:(_cmd,args,options)=>{
    const id=path.basename(path.dirname(options.cwd)),version=path.basename(path.resolve(options.cwd,'../../..'));
    launched.push(id+':'+version);
    return spawnService(process.execPath,[f.fake,id,version,args.at(-1),gate],options);
  }});
  const initial=await probePortal(PORT),before=await readJson(ports);
  await put(marker,{schemaVersion:1,mayBeRunning:true,packageDirectory:full,versions:plan.versions,confirmedAt:new Date().toISOString(),
    configId:initial.configId,instanceId:initial.instanceId,releaseSources:plan.releaseSources});
  const update=async directory=>{
    const candidate=await loadNativePlan(directory,live,{probe:async()=>{}});
    return requestPortalUpdate(live,await probePortal(PORT),path.basename(directory),candidate.configId);
  };
  const read=async id=>(await fetch(await browserOrigin(live)+'/'+id+'/')).text();
  assert.equal((await fetch(ORIGIN+'/api/portal/update-applications',{method:'POST',body:'{}'})).status,403);
  await assert.rejects(requestPortalUpdate(live,initial,'../outside',initial.configId),/不匹配/);
  const save=await fetch(await browserOrigin(live)+'/leads/save',{method:'POST',body:'draft'});
  const switching=update(next);
  try{
    for(let i=0;i<250;i++){
      const response=await fetch(await browserOrigin(live)+'/leads/');await response.text();
      if(response.status===503)break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.equal((await fetch(await browserOrigin(live)+'/leads/')).status,503);
    assert.equal(await read('other'),'planhub-001');
    assert.deepEqual((await readJson(ports)).processes,before.processes);
  }finally{await put(gate,'finish');await switching;}
  assert.equal(await save.text(),'saving done');
  const after=await readJson(ports),confirmed=await readJson(marker);
  assert.equal(after.instanceId,initial.instanceId);
  assert.notEqual(after.processes.leads,before.processes.leads);
  assert.equal(after.processes.forecast,before.processes.forecast);
  assert.equal(await read('leads'),'planhub-002');
  await assert.rejects(update(broken),/已恢复本批原版本/);
  assert.deepEqual(await readJson(marker),confirmed);
  assert.equal((await readJson(ports)).processes.other,before.processes.other);
  assert.equal(server.runtime.identity.configId,confirmed.configId);
  assert.equal(await read('leads'),'planhub-002');
  assert.equal(await read('forecast'),'planhub-001');
  assert.equal(await read('other'),'planhub-001');
  assert.deepEqual(launched.slice(-4),['leads:planhub-003','forecast:planhub-003','forecast:planhub-001','leads:planhub-002']);
  await update(await bundle('planhub-004',['leads','forecast']));
  const final=await readJson(marker);
  assert.deepEqual(final.updatedApplications,['leads','forecast']);
  assert.equal(final.instanceId,initial.instanceId);
  assert.equal((await readJson(ports)).processes.other,before.processes.other);
  assert.equal(await read('leads'),'planhub-004');
  assert.equal(await read('forecast'),'planhub-004');
  await stopNativePreview(live);
  await assert.rejects(access(ports),{code:'ENOENT'});
});

test('runtime tree still rejects nested links and checks the runtime before scanning data',async t=>{
  const f=await fixture(t,{dynamic:false}),link=path.join(f.runtimeRoot,'database','nested');
  await mkdir(path.dirname(link),{recursive:true});
  await symlink(f.root,link,'junction');
  await assert.rejects(loadNativePlan(f.packageRoot,f.runtimeRoot),/Linked preview/);
  const reuse=path.join(f.root,'planhub-reuse');
  await cp(f.packageRoot,reuse,{recursive:true,filter:file=>path.basename(file)!=='runtime'});
  const files=await hashFiles(reuse);delete files['delivery.json'];
  await put(path.join(reuse,'delivery.json'),{...f.manifest,files,runtimeMode:'reuse'});
  await assert.rejects(loadNativePlan(reuse,f.runtimeRoot),/No verified compatible sibling/);
  await unlink(link);
});

test('successive selective switches retain each last confirmed release and preflight all reused files',{skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t,{dynamic:false,staticChild:true}),live=path.join(f.root,'planhub-runtime');
  const source={...f.config,publicOrigin:'https://planhub.example.org'};delete source.preview;
  await put(path.join(live,'config.json'),source);await mkdir(path.join(live,'shared'));
  const full=path.join(f.root,'planhub-001'),marker=path.join(live,'native-direct.json');
  await cp(f.packageRoot,full,{recursive:true});
  const node=path.join(full,'runtime/node/node.exe');await cp(process.execPath,node);
  const {hashFile}=await fromHarness('delivery-validation.mjs');
  f.manifest.files['runtime/node/node.exe']=await hashFile(node);
  await put(path.join(full,'delivery.json'),f.manifest);
  async function update(name,id,html){
    const target=path.join(f.root,name);
    for(const item of ['bindings.json','launcher','deploy.ps1','compose.json','build-docker.ps1'])await cp(path.join(full,item),path.join(target,item),{recursive:true});
    const payload={'index.html':html};
    if(id==='planhub')payload['config/apps.json']=await readFile(path.join(full,'releases/planhub/payload/config/apps.json'),'utf8');
    await release(target,id,payload);
    const file=path.join(target,'releases',id,'app-release.json');
    await put(file,{...await readJson(file),version:name});
    await put(path.join(target,'delivery.json'),{...f.manifest,complete:false,selective:true,runtimeMode:'reuse',applications:[id],versions:{[id]:name},files:await hashFiles(target)});
    return target;
  }
  const child=await update('planhub-002','leads','child v2'),portal=await update('planhub-003','planhub','home v3');
  const launch=directory=>switchNativePreview(directory,live,'DEPT\\user',{settleMs:100,timeoutMs:15000});
  await assert.rejects(launch(child),/上次成功试运行/);
  const original=await launch(full);
  const baseline=await readJson(marker);
  assert.equal(baseline.releaseSources.leads.directory,full);
  delete baseline.releaseSources; // Previous full deliveries stored one packageDirectory.
  await put(marker,baseline);
  const changed=await launch(child);
  assert.equal(changed.instanceId,original.instanceId);
  assert.deepEqual(changed.updatedApplications,['leads']);
  assert.match(await (await fetch(await browserOrigin(live))).text(),/Fixture portal/);
  assert.equal(await (await fetch(await browserOrigin(live)+'/leads/')).text(),'child v2');
  const first=await readJson(marker);
  assert.deepEqual(first.versions,{planhub:'fixture-v1',leads:'planhub-002'});
  const previousFile=path.join(child,'releases/leads/payload/index.html');
  await put(previousFile,'damaged');
  await assert.rejects(launch(portal),/无法复用 leads/);
  assert.equal((await probePortal(PORT)).instanceId,first.instanceId);
  assert.deepEqual(await readJson(marker),first);
  await put(previousFile,'child v2');
  const current=await launch(portal);
  assert.notEqual(current.instanceId,original.instanceId);
  assert.equal((await launch(portal)).instanceId,current.instanceId);
  assert.equal(await (await fetch(await browserOrigin(live))).text(),'home v3');
  assert.equal(await (await fetch(await browserOrigin(live)+'/leads/')).text(),'child v2');
  const receipt=await readJson(marker);
  assert.deepEqual(receipt.versions,{planhub:'planhub-003',leads:'planhub-002'});
  assert.equal(receipt.releaseSources.leads.directory,child);
  assert.equal(receipt.releaseSources.planhub.directory,portal);
  await stopNativePreview(live);
  await put(marker,{schemaVersion:1,mayBeRunning:false,lastConfirmed:receipt});
  const retry=await loadNativePlan(portal,live);
  assert.deepEqual(retry.versions,receipt.versions);
  receipt.releaseSources.leads.directory=path.join(f.root,'outside','planhub-002');
  await put(marker,receipt);
  await assert.rejects(loadNativePlan(portal,live),/来源必须是同层/);
});

test('a runtime-free delivery starts a static preview using an unchanged sibling Windows Node runtime',async t=>{
  const f=await fixture(t,{dynamic:false,staticChild:true});await stopOnExit(t,f);
  const runtime=path.join(f.packageRoot,'runtime');
  assert.equal(path.dirname(runtime),f.packageRoot);assert.equal(path.basename(runtime),'runtime');
  await rm(runtime,{recursive:true});
  f.manifest.runtimeMode='reuse';
  for(const name of Object.keys(f.manifest.files))if(name.startsWith('runtime/'))delete f.manifest.files[name];
  await put(path.join(f.packageRoot,'delivery.json'),f.manifest);
  const previous=path.join(f.root,'planhub-001'),node=path.join(previous,'runtime/node/node.exe');
  await mkdir(path.dirname(node),{recursive:true});await cp(process.execPath,node);
  const {hashFile}=await fromHarness('delivery-validation.mjs'),nodeHash=await hashFile(node);
  await put(path.join(previous,'delivery.json'),{schemaVersion:2,platform:'windows/amd64+linux/amd64',complete:true,runtimeMode:'included',files:{'runtime/node/node.exe':nodeHash}});
  const environmentBefore=await hashFiles(previous),saved=path.join(f.runtimeRoot,'data/fixture/saved.txt');
  await put(saved,'retain test maintenance data');
  const configBefore=await readFile(path.join(f.runtimeRoot,'config.json'));
  const plan=await loadNativePlan(f.packageRoot,f.runtimeRoot);
  assert.equal(plan.node,node);assert.equal(plan.runtimeDirectory,path.join(previous,'runtime'));
  const first=await startNativePreview(f.packageRoot,f.runtimeRoot,{settleMs:100,timeoutMs:10000});
  assert.equal(first.reused,false);
  assert.equal(await (await fetch(ORIGIN+'/leads/')).text(),'Fixture static application');
  const identity=await probePortal(PORT);assert.notEqual(identity.pid,process.pid);
  assert.equal(identity.configId,plan.configId);
  await stopNativePreview(f.runtimeRoot);await freePreviewPort(PORT);
  await assert.rejects(readFile(path.join(f.packageRoot,'runtime/node/node.exe')),/ENOENT/);
  assert.deepEqual(await hashFiles(previous),environmentBefore);
  assert.equal(await readFile(saved,'utf8'),'retain test maintenance data');
  assert.deepEqual(await readFile(path.join(f.runtimeRoot,'config.json')),configBefore);
});

test('a failed child startup releases all reservations and its own metadata',async t=>{
  const f=await fixture(t),plan=await loadNativePlan(f.packageRoot,f.runtimeRoot);
  await assert.rejects(runNativePreview(plan,{startService(command,args,options){return spawnService(process.execPath,['-e','process.exit(7)'],options);},serviceTimeoutMs:1000}),/did not start/);
  await assert.rejects(readFile(path.join(f.runtimeRoot,'native-owner.json')),/ENOENT/);
  await assert.rejects(readFile(path.join(f.runtimeRoot,'native-ports.json')),/ENOENT/);
  await freePreviewPort(PORT);await freePreviewPort(f.port);
});

test('a matching foreign health listener is rejected before any request while the owned child is still starting',{skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t),plan=await loadNativePlan(f.packageRoot,f.runtimeRoot);let foreign,requests=0,child;
  t.after(()=>close(foreign));
  await assert.rejects(runNativePreview(plan,{startService(_command,args){
    const port=Number(args[args.indexOf('--port')+1]);
    foreign=http.createServer((_request,response)=>{requests++;response.setHeader('Content-Type','application/json');response.end(JSON.stringify({ok:true,app:'vehicle-config'}));});
    foreign.listen(port,'127.0.0.1');
    child=spawnService(process.execPath,['-e','setTimeout(()=>process.exit(7),5000)'],{logDirectory:path.join(f.runtimeRoot,'logs/race')});return child;
  },serviceTimeoutMs:5000}),/does not belong to the process/);
  assert.equal(requests,0);assert.equal(foreign.listening,true);assert.equal(await probePortal(PORT),null);
  await assert.rejects(readFile(path.join(f.runtimeRoot,'native-ports.json')),/ENOENT/);
});

test('legacy 4174 snapshots can be securely stopped without touching the new public port',async t=>{
  const f=await fixture(t,{dynamic:false}),legacyPort=4174;
  f.config.publicOrigin='http://127.0.0.1:'+legacyPort;f.config.port=legacyPort;await put(path.join(f.runtimeRoot,'config.json'),f.config);
  const runtime=await createPortalInstance(f.runtimeRoot,legacyPort,'legacy-fixture'),owner=path.join(f.runtimeRoot,'native-owner.json');
  await put(owner,{pid:process.pid,lease:'legacy-fixture'});
  const portal=createServer({root:f.runtimeRoot,portalRoot:path.join(f.packageRoot,'releases/planhub/payload'),applications:{},runtime});
  const unrelated=http.createServer((_request,response)=>response.end('keep running'));
  await listen(unrelated,PORT);t.after(()=>close(unrelated));await listen(portal,legacyPort);t.after(()=>close(portal));await registerPortal(f.runtimeRoot,runtime);
  runtime.stop=()=>{portal.close();portal.closeAllConnections?.();void unlink(owner);void unregisterPortal(f.runtimeRoot,runtime);};
  await stopNativePreview(f.runtimeRoot);assert.equal(unrelated.listening,true);await freePreviewPort(legacyPort);
});

test('Windows entry rejects invalid settings and leaves the active preview unchanged',async t=>{
  const f=await fixture(t,{dynamic:false}),live=path.join(f.root,'planhub-runtime');
  const source={...f.config,publicOrigin:'http://192.0.2.1:4173'};delete source.preview;
  await put(path.join(live,'config.json'),source);
  await put(path.join(live,'shared','preserved.txt'),'shared input');
  const launch=()=>switchNativePreview(f.packageRoot,live,'DEPT\\user',{settleMs:100,timeoutMs:10000});
  const old=await launch();
  for(const bad of [{windowsPreviewDomain:'BAD\\name'},{windowsPreviewDomain:'TEST',publicOrigin:'http://127.0.0.1:4173'},
    {windowsPreviewDomain:'TEST',publicOrigin:'http://192.0.2.1:4173/app/'},{windowsPreviewDomain:'TEST'}]){
    await put(path.join(live,'config.json'),{...source,...bad});
    await assert.rejects(launch(),/windowsPreviewDomain|publicOrigin|Windows entry is missing|Windows preview requires/);
    assert.equal((await probePortal(PORT)).instanceId,old.instanceId);
  }
});

test('switch to Windows authentication automatically keeps the original port and stops only the owned worker',{skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t,{dynamic:false}),live=path.join(f.root,'planhub-runtime');
  const source={...f.config,publicOrigin:'http://192.0.2.1:4173'};delete source.preview;
  await put(path.join(live,'config.json'),source);
  await put(path.join(live,'shared','input.txt'),'shared input');
  for(const name of ['windows-entry.cs','windows-entry.ps1'])
    await cp(path.join(sourceScripts,name),path.join(f.packageRoot,'launcher',name));
  const files=await hashFiles(f.packageRoot);delete files['delivery.json'];
  await put(path.join(f.packageRoot,'delivery.json'),{...f.manifest,files});
  const launch=()=>switchNativePreview(f.packageRoot,live,'DEPT\\user',{settleMs:100,timeoutMs:30000});
  const old=await launch();
  const windows={...source,windowsPreviewDomain:'TEST',himaPostMessage:true};
  await put(path.join(live,'config.json'),{...windows,himaPostMessage:'true'});
  await assert.rejects(launch(),/himaPostMessage/);
  assert.equal((await probePortal(PORT)).instanceId,old.instanceId);
  await put(path.join(live,'config.json'),windows);
  const receipt=await launch();
  assert.equal(receipt.port,PORT);
  assert.notEqual(receipt.instanceId,old.instanceId);
  assert.equal((await launch()).instanceId,receipt.instanceId);
  const ports=await readJson(path.join(live,'native-ports.json'));
  assert.ok(ports.windowsEntryPid>0);
  const guest=await fetch(ORIGIN,{headers:{'Sec-Fetch-Dest':'document'}});
  assert.equal(guest.status,200);
  assert.equal(guest.headers.get('www-authenticate'),null);
  assert.doesNotMatch(await guest.text(),/name="planhub-hima"/);
  const embedded=await fetch(ORIGIN,{headers:{'Sec-Fetch-Dest':'iframe'}});
  assert.match(await embedded.text(),/name="planhub-hima"/);
  const menu=ORIGIN+'/config/apps.json';
  const headers={'X-PlanHub-Login':'windows'};
  const direct=await fetch(menu,{headers});
  assert.equal(direct.status,401);
  assert.equal(direct.headers.get('www-authenticate'),'Negotiate');
  const rejected=await fetch(menu,{headers:{...headers,Authorization:'Negotiate dGVzdA=='}});
  assert.equal(rejected.status,401);
  assert.equal(rejected.headers.get('www-authenticate'),'Negotiate');
  assert.equal((await fetch(menu,{headers:{...headers,Authorization:'Basic dGVzdA=='}})).status,403);
  assert.equal((await fetch(await browserOrigin(live))).status,200);
  await stopNativePreview(live);
  assert.throws(()=>process.kill(ports.windowsEntryPid,0),{code:'ESRCH'});
});
