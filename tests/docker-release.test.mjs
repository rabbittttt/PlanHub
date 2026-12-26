import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm,cp,rename} from 'node:fs/promises';
import {buildDelivery,resumeDelivery} from '../scripts/build-delivery.mjs';
import {collectWindowsRuntime} from '../scripts/build-delivery.mjs';
import {spawnSync} from 'node:child_process';
import {hashFile,validateDelivery,runtimeContract,validateBindings} from '../scripts/delivery-validation.mjs';
import {loadRuntimeBindings} from '../scripts/service-ports.mjs';
import {loadAppIntegrations} from '../scripts/app-integrations.mjs';
import {readRelease} from '../scripts/release-validation.mjs';
import {validateRuntime,containerSpec,createContainerPortal,checkService} from '../scripts/container-runtime.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const profilePath=path.join(root,'deploy/publish.example.json');
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const json=(file,value)=>writeFile(file,JSON.stringify(value,null,2)+'\n');
const config={schemaVersion:1,publicOrigin:'https://portal.internal',proxySecret:'a'.repeat(64),sopSecret:'b'.repeat(64),vehicleSecret:'c'.repeat(64),sharedDirectory:'shared',quicklookSourceBase:'shared'};
async function temporary(t){const dir=await mkdtemp(path.join(os.tmpdir(),'planhub-docker-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir;}
async function release(base,id,files,{type='static',healthPath='/',entryPoint=type==='static'?'index.html':'server.py'}={}){
  const directory=path.join(base,id);await mkdir(path.join(directory,'payload'),{recursive:true});const entries=[];
  for(const [name,text] of Object.entries(files)){
    const bytes=Buffer.from(text),file=path.join(directory,'payload',name);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,bytes);
    entries.push({path:name,bytes:bytes.length,sha256:sha(bytes)});
  }
  await json(path.join(directory,'app-release.json'),{schemaVersion:1,appId:id,version:'v1',type,basePath:`/${id}/`,entryPoint,sourceRevision:'fixture',dataMode:type==='static'?'stateless':'external',healthPath,files:entries});
  return directory;
}
function dashboardRelease(base,id,page){
  const entryPoint='serve_'+id+'_dashboard.py';
  return release(base,id,{'index.html':page,[entryPoint]:'# fixture service','requirements.txt':'openpyxl>=3.1,<4\n'},
    {type:'service',healthPath:'/healthz',entryPoint});
}
async function fakeRuntime(output,{requirements}){
  await mkdir(path.join(output,'node'),{recursive:true});await writeFile(path.join(output,'node/node.exe'),'fixture Node, never executed');
  if(requirements.length){
    const libraries=path.join(output,'python/Lib/site-packages/sklearn/.libs');
    await mkdir(libraries,{recursive:true});
    await writeFile(path.join(libraries,'vcomp140.dll'),'fixture wheel DLL');
    await writeFile(path.join(output,'python/python.exe'),'fixture Python, never executed');
  }
}
test('delivery packages unchanged releases, Windows runtime and Linux materials without Docker',async t=>{
  const base=await temporary(t);
  const portal=await release(base,'planhub',{'index.html':'portal','config/apps.json':JSON.stringify({groups:[{apps:[{id:'leads',enabled:true},{id:'boutique',enabled:true}]}]})});
  const leads=await dashboardRelease(base,'leads','original child page'),before=await hashFile(path.join(leads,'app-release.json'));
  const boutique=await dashboardRelease(base,'boutique','boutique fixture');
  const destination=path.join(base,'delivery');
  await buildDelivery([portal,leads,boutique],destination,{complete:true,profilePath,collectRuntime:fakeRuntime});
  assert.equal(await hashFile(path.join(leads,'app-release.json')),before);
  const names=await readdir(destination);assert.ok(names.every(name=>/^[\x20-\x7e]+$/.test(name)));assert.ok(!names.includes('images.tar'));
  for(const name of ['prepare.cmd','preview.cmd','stop-preview.cmd','build-docker.cmd','start-docker.cmd','stop-docker.cmd']){
    assert.ok(names.includes(name));
    assert.match(await readFile(path.join(destination,name),'utf8'),/deployment-log\.ps1/i,name);
  }
  for(const name of ['deployment-log.ps1','runtime','releases','launcher','docker'])assert.ok(names.includes(name));
  assert.ok(!(await readdir(path.join(destination,'launcher'))).includes('migrate-storage.py'));
  assert.ok(!names.includes('start.cmd')&&!names.includes('stop.cmd'));
  const {manifest,releases,bindings}=await validateDelivery(destination,{requireComplete:true}),compose=JSON.parse(await readFile(path.join(destination,'compose.json')));
  assert.deepEqual(Object.keys(bindings).sort(),['boutique','leads','planhub']);
  assert.deepEqual(Object.keys(compose.services.planhub.depends_on).sort(),['boutique','leads','network']);
  for(const name of ['health-check.mjs','runtime_requirements.py','windows-entry.mjs','windows-entry.ps1','windows-entry.cs','hima-preview.mjs'])assert.ok(manifest.files['launcher/'+name],name);
  for(const [name,hash] of Object.entries(manifest.files))assert.equal(await hashFile(path.join(destination,name)),hash);
  assert.deepEqual(manifest.applications,['planhub','leads','boutique']);assert.equal(manifest.complete,true);
  assert.equal(compose.services.leads.network_mode,'service:network');assert.equal(compose.services.leads.pull_policy,'never');
  assert.equal(compose.services.leads.volumes[0].target,'/runtime');assert.equal(compose.services.leads.read_only,true);
  assert.equal(Object.values(compose.services).filter(v=>v.ports).length,1);
  assert.equal(await readFile(path.join(destination,'releases/leads/payload/index.html'),'utf8'),'original child page');
  assert.equal(await hashFile(path.join(destination,'releases/leads/app-release.json')),before);
  assert.equal(await readFile(path.join(destination,'releases/boutique/payload/index.html'),'utf8'),'boutique fixture');
  assert.ok(manifest.files['runtime/python/python.exe']);
  assert.equal(manifest.files['runtime/python/Lib/site-packages/sklearn/.libs/vcomp140.dll'],sha('fixture wheel DLL'));
  for(const id of ['leads','boutique']){
    const release=releases[id];
    const spec=containerSpec(id,bindings[id],config,{payload:release.payload});
    assert.equal(spec.args[0],'-B');
    assert.equal(path.normalize(spec.args[1]),path.join(release.payload,release.manifest.entryPoint));
    assert.equal(await readFile(path.join(release.payload,'requirements.txt'),'utf8'),'openpyxl>=3.1,<4\n');
  }
  assert.equal(compose.services.boutique.network_mode,'service:network');
  const dockerfile=await readFile(path.join(destination,'docker/leads.Dockerfile'),'utf8');
  assert.match(dockerfile,/COPY releases\/leads \.\/release/);assert.doesNotMatch(dockerfile,/runtime\/node|runtime\/python/);
  assert.match(await readFile(path.join(destination,'.dockerignore'),'utf8'),/^\*\*/);
  await assert.rejects(buildDelivery([portal,leads,boutique],destination,{complete:true,profilePath,collectRuntime:fakeRuntime}),/exists/);
  await assert.rejects(buildDelivery([portal],path.join(base,'incomplete'),{complete:true,collectRuntime:fakeRuntime}),/Incomplete/);
  await writeFile(path.join(destination,'runtime/node/node.exe'),'corrupted');await assert.rejects(validateDelivery(destination),/damaged/);
  await writeFile(path.join(leads,'payload/index.html'),'tampered');
  await assert.rejects(buildDelivery([leads],path.join(base,'tampered'),{collectRuntime:fakeRuntime}),/校验失败/);
});
test('runtime failure publishes no completed folder and undeclared files fail validation',async t=>{
  const base=await temporary(t),app=await release(base,'planhub',{'index.html':'original','config/apps.json':'{"groups":[]}'}),destination=path.join(base,'failed');
  await assert.rejects(buildDelivery([app],destination,{complete:true,collectRuntime:async()=>{throw new Error('missing dependency');}}),/missing dependency/);
  await assert.rejects(readFile(path.join(destination,'delivery.json')),/ENOENT/);
  assert.ok(!(await readdir(base)).some(name=>name.startsWith('.planhub-partial-')));
  await buildDelivery([app],destination,{collectRuntime:fakeRuntime});
  await writeFile(path.join(destination,'extra.txt'),'undeclared');await assert.rejects(validateDelivery(destination),/file set/);
});

test('final rename retries transient Windows errors without rebuilding or replacing an existing version',async t=>{
  const base=await temporary(t),destination=path.join(base,'delivery');
  const app=await release(base,'planhub',{'index.html':'portal','config/apps.json':'{"groups":[]}'});
  const delays=[],errors=['EPERM','EBUSY','EACCES'];
  let collections=0;
  await buildDelivery([app],destination,{
    collectRuntime:async (...args)=>{collections++;await fakeRuntime(...args);},
    renameOptions:{
      wait:async ms=>{delays.push(ms);assert.ok(!(await readdir(base)).includes('delivery'));},
      move:async (source,target)=>{
        if(errors.length)throw Object.assign(new Error('held open'),{code:errors.shift()});
        await rename(source,target);
      }
    }
  });
  assert.equal(collections,1);
  assert.equal(delays.length,3);
  await validateDelivery(destination);
  const collision=path.join(base,'appeared');
  let moves=0;
  await assert.rejects(buildDelivery([app],collision,{withoutRuntime:true,renameOptions:{
    move:async ()=>{moves++;throw Object.assign(new Error('busy'),{code:'EPERM'});},
    wait:async ()=>{await mkdir(collision);await writeFile(path.join(collision,'existing'),'untouched');}
  }}),/already exists/);
  assert.equal(moves,1);
  assert.equal(await readFile(path.join(collision,'existing'),'utf8'),'untouched');
});

test('complete program-only update skips Windows environment collection and remains a valid Docker delivery',async t=>{
  const base=await temporary(t);
  const portal=await release(base,'planhub',{'index.html':'portal','config/apps.json':JSON.stringify({groups:[{apps:[{id:'leads',enabled:true}]}]})});
  const leads=await dashboardRelease(base,'leads','updated page'),destination=path.join(base,'planhub-update');
  await buildDelivery([portal,leads],destination,{complete:true,profilePath,withoutRuntime:true,collectRuntime(){throw new Error('Program-only update must not collect an environment');}});
  const {manifest}=await validateDelivery(destination,{requireComplete:true});
  assert.equal(manifest.runtimeMode,'reuse');assert.match(manifest.snapshotContractHash,/^[a-f0-9]{64}$/);
  assert.ok(!(await readdir(destination)).includes('runtime'));assert.ok(!Object.keys(manifest.files).some(name=>name.startsWith('runtime/')));
  assert.ok(Object.keys(manifest.files).includes('runtime-common.ps1'));
  await assert.rejects(buildDelivery([leads],path.join(base,'partial'),{withoutRuntime:true}),/requires planhub/);
  manifest.runtimeMode='included';await json(path.join(destination,'delivery.json'),manifest);
  await assert.rejects(validateDelivery(destination),/runtime\/node/);
});
test('selective updates ship only requested releases and Docker services with the full routing contract',async t=>{
  const base=await temporary(t),options={profilePath,selective:true,withoutRuntime:true};
  const leads=await dashboardRelease(base,'leads','lead update'),boutique=await dashboardRelease(base,'boutique','boutique update');
  const registry=JSON.parse(await readFile(path.join(root,'portal/config/apps.json'),'utf8'));
  const enabled=['planhub',...registry.groups.flatMap(group=>group.apps).filter(app=>app.enabled).map(app=>app.id)];
  const configured=await loadRuntimeBindings(root,profilePath);
  const expected=Object.fromEntries(Object.entries(configured).filter(([id])=>enabled.includes(id)));
  for(const selected of [[leads],[leads,boutique]]){
    const output=path.join(base,'planhub-'+selected.length),ids=selected.map(item=>path.basename(item));
    await buildDelivery(selected,output,options);
    const {manifest,bindings}=await validateDelivery(output);
    assert.equal(manifest.complete,false);assert.equal(manifest.selective,true);assert.equal(manifest.runtimeMode,'reuse');
    assert.deepEqual(manifest.applications,ids);assert.deepEqual(Object.keys(manifest.versions),ids);
    assert.deepEqual((await readdir(path.join(output,'releases'))).sort(),[...ids].sort());
    assert.deepEqual(bindings,expected);assert.equal(manifest.contractHash,sha(JSON.stringify(runtimeContract(expected))));
    const compose=JSON.parse(await readFile(path.join(output,'compose.json')));
    assert.deepEqual(Object.keys(compose.services),['network',...ids]);
    assert.deepEqual(Object.keys(manifest.images),['network',...ids]);
    assert.ok(manifest.files['preview.cmd']&&manifest.files['stop-preview.cmd']);
    assert.ok(!(await readdir(output)).includes('runtime'));
    await assert.rejects(validateDelivery(output,{requireComplete:true}),/complete current/);
    if(process.platform==='win32'){
      const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toUpperCase()!=='PSMODULEPATH'));
      const result=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(output,'deploy.ps1'),'-Action','Validate'],{env,encoding:'utf8',windowsHide:true});
      assert.equal(result.status,0,result.stderr);
    }
  }
  const unknown=await release(base,'unknown',{'index.html':'not registered'});
  await assert.rejects(buildDelivery([unknown],path.join(base,'unregistered'),options),/未启用或未登记/);
  await assert.rejects(buildDelivery([leads],path.join(base,'bad-mode'),{selective:true}),/reuse/);
  const never=path.join(base,'no-delivery');
  await writeFile(path.join(boutique,'payload/index.html'),'damaged');
  await assert.rejects(buildDelivery([leads,boutique],never,options),/校验失败/);
  await assert.rejects(readdir(never),/ENOENT/);
});
test('default deliveries require the registered application set and include the Windows preview launcher',async t=>{
  const base=await temporary(t),app=await release(base,'quicklook',{'server.py':'# source-owned fixture','requirements.txt':'openpyxl>=3.1,<4\n'},{type:'service',healthPath:'/healthz'});
  const destination=path.join(base,'dynamic');
  await assert.rejects(buildDelivery([app],destination),/requires planhub/);
  const portal=await release(base,'planhub',{'index.html':'portal','config/apps.json':'{"groups":[{"apps":[{"id":"quicklook","enabled":true}]}]}'});
  await assert.rejects(buildDelivery([portal],destination),/Incomplete delivery/);
  await buildDelivery([portal,app],destination,{withoutRuntime:true});
  const {manifest}=await validateDelivery(destination);assert.equal(manifest.runtimeMode,'reuse');
  assert.equal(await readFile(path.join(destination,'releases/quicklook/payload/requirements.txt'),'utf8'),'openpyxl>=3.1,<4\n');
  assert.ok(manifest.files['preview.cmd']);assert.ok(manifest.files['stop-preview.cmd']);
  assert.match(manifest.images.quicklook.fingerprint,/^[a-f0-9]{64}$/);
  assert.match(await readFile(path.join(destination,'docker/quicklook.Dockerfile'),'utf8'),/RUN python -m pip install/);
});
test('actual bundled Node runs without the build computer PATH or a Node installation', {skip:process.platform!=='win32'||process.arch!=='x64'}, async t=>{
  const base=await temporary(t),output=path.join(base,'runtime');await collectWindowsRuntime(output,{requirements:[]});
  const env={...process.env,PATH:path.join(process.env.SystemRoot,'System32')};
  delete env.NODE_OPTIONS;delete env.NODE_PATH;
  const result=spawnSync(path.join(output,'node/node.exe'),['-e',"process.stdout.write(require('node:crypto').createHash('sha256').update('portable').digest('hex'))"],{cwd:base,env,encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);assert.equal(result.stdout,sha('portable'));
  const licenseName=(await readdir(path.join(output,'node'))).find(name=>/^LICENSE\.(txt|rtf)$/.test(name));
  assert.ok(licenseName);assert.ok((await readFile(path.join(output,'node',licenseName))).length>1000);
});
test('binary-only Node installation packages offline with the exact bundled license', {skip:process.platform!=='win32'||process.arch!=='x64'}, async t=>{
  const catalog=JSON.parse(await readFile(path.join(root,'deploy/licenses/node/index.json'),'utf8'));
  if(!catalog.versions[process.version]){t.skip('The current Node version has no checked-in offline fallback.');return;}
  const base=await temporary(t),bare=path.join(base,'bare-node'),output=path.join(base,'collected');await mkdir(bare);
  const executable=path.join(bare,'node.exe');await cp(process.execPath,executable);
  const moduleUrl=pathToFileURL(path.join(root,'scripts/build-delivery.mjs')).href;
  const script=`const {collectWindowsRuntime}=await import(${JSON.stringify(moduleUrl)});await collectWindowsRuntime(process.argv[1],{requirements:[]});`;
  const result=spawnSync(executable,['--input-type=module','-e',script,output],{cwd:base,encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(await readFile(path.join(output,'node/LICENSE.txt')),await readFile(path.join(root,'deploy/licenses/node',process.version+'.LICENSE.txt')));
  assert.deepEqual((await readdir(bare)).sort(),['node.exe']);
});
test('streamed payload verification checks both independent manifests, byte count and completeness',async t=>{
  const base=await temporary(t),destination=path.join(base,'program');
  const portal=await release(base,'planhub',{'index.html':'x'.repeat(150000),'config/apps.json':'{"groups":[]}'});
  await buildDelivery([portal],destination,{profilePath,withoutRuntime:true});
  const deliveryPath=path.join(destination,'delivery.json');
  const delivery=JSON.parse(await readFile(deliveryPath));
  const file='releases/planhub/payload/index.html',manifest='releases/planhub/app-release.json';
  const record=JSON.parse(await readFile(path.join(destination,manifest)));
  const changed='y'.repeat(150000);
  await writeFile(path.join(destination,file),changed);
  await assert.rejects(validateDelivery(destination),/damaged/);
  delivery.files[file]=sha(changed);await json(deliveryPath,delivery);
  await assert.rejects(validateDelivery(destination),/发布文件校验失败/);
  const entry=record.files.find(e=>e.path==='index.html');
  entry.sha256=sha(changed);entry.bytes++;
  await json(path.join(destination,manifest),record);
  delivery.files[manifest]=await hashFile(path.join(destination,manifest));
  await json(deliveryPath,delivery);
  await assert.rejects(validateDelivery(destination),/发布文件校验失败/);
  entry.bytes--;
  await json(path.join(destination,manifest),record);
  delivery.files[manifest]=await hashFile(path.join(destination,manifest));
  await json(deliveryPath,delivery);
  await validateDelivery(destination);
  const extra='releases/planhub/payload/extra.txt';
  await writeFile(path.join(destination,extra),'outside inner list');
  delivery.files[extra]=sha('outside inner list');await json(deliveryPath,delivery);
  await assert.rejects(validateDelivery(destination),/文件集合/);
});

test('release validation rejects undeclared private data and checksum or case collisions',async t=>{
  const base=await temporary(t),app=await release(base,'leads',{'index.html':'original'});
  await writeFile(path.join(app,'payload/secret.db'),'private');await assert.rejects(readRelease(app,'leads'),/私有路径/);
  await rm(path.join(app,'payload/secret.db'));
  const file=path.join(app,'app-release.json'),manifest=JSON.parse(await readFile(file));manifest.files.push({...manifest.files[0],path:'INDEX.HTML'});await json(file,manifest);
  await assert.rejects(readRelease(app,'leads'),/清单无效/);
});
test('container contracts keep original loopback, public prefix, external paths and required identities',async()=>{
  const bindings=await loadRuntimeBindings(root,profilePath);
  assert.equal(validateRuntime(config),config);
  const embedded={...config,accountParentOrigin:'https://company.example'};
  assert.equal(validateRuntime(embedded),embedded);
  assert.throws(()=>validateRuntime({...embedded,accountParentOrigin:'https://company.example/path'}),/accountParentOrigin/);
  assert.throws(()=>validateRuntime({...config,sharedDirectory:'../private'}),/relative paths/);
  assert.throws(()=>validateRuntime({...config,publicOrigin:'https://portal.example.invalid'}),/publicOrigin/);
  const order=containerSpec('orderiq',bindings.orderiq,config);assert.ok(order.args.includes('/runtime/data/orderiq/runtime'));assert.ok(order.args.includes('127.0.0.1'));
  const sop=containerSpec('sop',bindings.sop,config);assert.equal(sop.env.SOP_LOCAL_RELEASE_SECRET,config.sopSecret);assert.equal(sop.env.SOP_LOG_DIR,'/runtime/logs/sop');
  const vehicle=containerSpec('vehicle-config',bindings['vehicle-config'],config);assert.ok(vehicle.args.includes('--require-proxy-identity'));assert.equal(vehicle.env.VEHICLE_CONFIG_PROXY_SECRET,config.vehicleSecret);
  assert.equal(vehicle.data,'/runtime/shared/车型配置');
  for(const settings of [config,{...config,databaseDirectory:'custom/db',sharedDirectory:'alternate/shared'}]){
    const vehicleBinding=bindings['vehicle-config'];
    const expected=containerSpec('vehicle-config',vehicleBinding,settings).data;
    for(const pathApi of [path.posix,path.win32]){
      const runtime=pathApi===path.win32?'C:\\trial':'/runtime';
      const options={vehicleBinding,pathApi,runtime};
      const leads=containerSpec('leads',bindings.leads,settings,options);
      const boutique=containerSpec('boutique',bindings.boutique,settings,options);
      const shared=pathApi.join(runtime,settings.sharedDirectory);
      for(const [id,spec] of [['leads',leads],['boutique',boutique]]){
        assert.equal(spec.env.PLANHUB_APP_DATA_DIR,pathApi.join(runtime,settings.databaseDirectory??'data',id));
        assert.equal(spec.env.PLANHUB_APP_LOG_DIR,pathApi.join(runtime,'logs',id));
      }
      assert.equal(leads.env.LEADS_SHARED_ROOT,shared);
      assert.equal(pathApi.normalize(leads.env.BUZZ_DATA_ROOT),pathApi.join(runtime,settings.databaseDirectory??'data','buzz'));
      assert.equal(leads.env.VEHICLE_CONFIG_DIR,containerSpec('vehicle-config',vehicleBinding,settings,options).data);
      assert.equal(pathApi.normalize(boutique.env.BOUTIQUE_DATA_ROOT),pathApi.join(shared,'精品附件'));
    }
    for(const appId of ['orderiq','forecast']){
      const consumer=containerSpec(appId,bindings[appId],settings,{vehicleBinding});
      assert.equal(consumer.env.VEHICLE_CONFIG_CAMPAIGN_DB,expected+'/campaigns/campaigns.sqlite3');
      assert.equal(consumer.env.SHARED_DATA_ROOT,consumer.shared);
    }
  }
  assert.equal(vehicle.args[vehicle.args.indexOf('--data-dir')+1],vehicle.data);
  const custom=containerSpec('vehicle-config',bindings['vehicle-config'],{...config,sharedDirectory:'business/shared'});
  assert.equal(custom.data,'/runtime/business/shared/车型配置');
  const windows=containerSpec('vehicle-config',bindings['vehicle-config'],config,{runtime:'C:/runtime',pathApi:path.win32});
  assert.equal(windows.data,path.win32.join('C:/runtime','shared','车型配置'));
  assert.ok(windows.args.includes(windows.data));
  assert.throws(()=>containerSpec('vehicle-config',{...bindings['vehicle-config'],sharedDataDirectory:'../outside'},config),/relative paths/);
  assert.throws(()=>validateBindings({...bindings,'vehicle-config':{...bindings['vehicle-config'],sharedDataDirectory:'../outside'}},{}),/shared data directory/);
  const quick=containerSpec('quicklook',bindings.quicklook,{...config,quicklookSourceBase:'old-source-base'});assert.equal(quick.env.DATA_QUICKLOOK_SOURCE_BASE,'/runtime/old-source-base');
});
test('child defaults use one port registration and retired preview preferences cannot create a second source',async()=>{
  const bindings=await loadRuntimeBindings(root);
  assert.ok(Object.values(bindings).every(binding=>!Object.hasOwn(binding,'previewPort')));
  assert.equal(bindings.quicklook.port,9473);assert.equal(bindings.sop.port,8876);
  const integration=await loadAppIntegrations(root);
  assert.equal(new URL(integration.quicklook.target).port,String(bindings.quicklook.port));
  const legacy=structuredClone(bindings);legacy.quicklook.previewPort=43175;
  assert.deepEqual(runtimeContract(legacy),runtimeContract(bindings));
  const changed=structuredClone(bindings);changed.quicklook.port=changed.sop.port;
  assert.throws(()=>validateBindings(changed,{}),/duplicate runtime port/);
});
async function listen(t,server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.closeAllConnections?.();server.close(resolve);}));return server.address().port;}
function request(url,headers={}){return new Promise((resolve,reject)=>{const req=http.get(url,{headers},res=>{res.resume();res.on('end',()=>resolve({status:res.statusCode}));});req.on('error',reject);});}
test('authenticated gateway forwards verified per-request identity; forged headers do not reach child services',async t=>{
  const base=await temporary(t);await writeFile(path.join(base,'index.html'),'portal');let seen;
  const upstream=http.createServer((req,res)=>{seen={url:req.url,headers:req.headers};res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,app:'vehicle-config',public_prefix:'/vehicle-config/'}));});
  const backend=await listen(t,upstream),bindings={planhub:{type:'static'},'vehicle-config':{port:backend,stripPrefix:true},sop:{port:backend}};
  const server=createContainerPortal(base,bindings,config),port=await listen(t,server),url='http://127.0.0.1:'+port;
  assert.equal((await request(url)).status,403);
  const headers={Host:'portal.internal','X-PlanHub-Key':config.proxySecret,'X-PlanHub-User':'DEPT\\alice','X-Config-User':'forged','X-SOP-User':'forged','X-Config-Proxy-Key':'forged'};
  assert.equal((await request(url+'/vehicle-config/healthz',headers)).status,200);
  assert.equal(seen.headers['x-config-admin'],'0');
  assert.equal(seen.url,'/healthz');assert.equal(seen.headers['x-config-user'],'DEPT\\alice');assert.equal(seen.headers['x-config-proxy-key'],config.vehicleSecret);
  assert.equal(seen.headers['x-planhub-key'],undefined);assert.equal(seen.headers['x-sop-user'],undefined);
  await request(url+'/sop/api/health',headers);assert.equal(seen.url,'/sop/api/health');assert.equal(seen.headers['x-sop-user'],'b64:'+Buffer.from('DEPT\\alice').toString('base64'));assert.equal(seen.headers['x-sop-proxy-key'],config.sopSecret);
  assert.equal(seen.headers['x-planhub-key'],undefined);assert.equal(seen.headers['x-config-user'],undefined);
  assert.equal((await request(url,{...headers,'X-PlanHub-Key':'bad'})).status,403);
  assert.equal((await request(url,{...headers,Host:'attacker.internal'})).status,403);
  await checkService('planhub',{port,healthPath:'/',type:'static'},config);
});

test('forecast receives only its own credential and the verified administrator',async t=>{
  const base=await temporary(t),id='forecast';
  await mkdir(path.join(base,'config'));
  await json(path.join(base,'config/apps.json'),{groups:[{apps:[{id,enabled:true}]}]});
  const seen=[],scopes=[];
  const port=await listen(t,http.createServer((req,res)=>{
    scopes.push(req.headers['x-planhub-forecast-storage']);
    seen.push([req.headers['x-planhub-forecast-admin'],req.headers['x-planhub-forecast-key']]);
    res.end('ok');
  }));
  const settings={...config,accessAdmins:['admin','unassigned'],appAccess:[{accounts:['admin','member'],apps:[id]}]};
  const key=containerSpec(id,{port},settings).env.SALES_FORECAST_PROXY_SECRET;
  assert.match(key,/^[a-f0-9]{64}$/);
  assert(![config.proxySecret,config.vehicleSecret,config.sopSecret].includes(key));
  const gateway=createContainerPortal(base,{[id]:{port}},settings,{root:base});
  const url='http://127.0.0.1:'+await listen(t,gateway)+'/forecast/';
  for(const [actor,status] of [['admin',200],['member',200],['unassigned',403],['MEMBER',200]]){
    const result=await request(url,{Host:'portal.internal','X-PlanHub-Key':config.proxySecret,
      'X-PlanHub-User':actor,'X-PlanHub-Forecast-Storage':'forged','X-PlanHub-Forecast-Admin':'admin','X-PlanHub-Forecast-Key':'forged'});
    assert.equal(result.status,status);
  }
  assert.deepEqual(seen,[['admin',key],[undefined,undefined],[undefined,undefined]]);
  for(const scope of scopes){
    assert.match(scope,/^[a-f0-9]{64}$/);
    assert.notEqual(scope,key);
  }
  assert.notEqual(scopes[0],scopes[1]);
  assert.equal(scopes[1],scopes[2]);
});

test('vehicle-config receives the same administrator decision as the portal after app authorization',async t=>{
  const base=await temporary(t), id='vehicle-config';
  await mkdir(path.join(base,'config'));
  await json(path.join(base,'config/apps.json'),{groups:[{apps:[{id,enabled:true}]}]});
  const seen=[];
  const port=await listen(t,http.createServer((req,res)=>{
    seen.push([req.headers['x-config-user'],req.headers['x-config-admin']]);
    res.end('ok');
  }));
  const settings={...config,accessAdmins:['DEPT\\admin','DEPT\\unassigned'],
    appAccess:[{accounts:['DEPT\\admin','DEPT\\member'],apps:[id]}]};
  const server=createContainerPortal(base,{[id]:{port}},settings,{root:base});
  const url='http://127.0.0.1:'+await listen(t,server)+'/vehicle-config/api/session';
  for(const [actor,status] of [['DEPT\\ADMIN',200],['DEPT\\member',200],['DEPT\\unassigned',403]]){
    const result=await request(url,{Host:'portal.internal','X-PlanHub-Key':config.proxySecret,
      'X-PlanHub-User':actor,'X-Config-Admin':'1','X-Config-User':'DEPT\\admin'});
    assert.equal(result.status,status);
  }
  assert.deepEqual(seen,[['DEPT\\ADMIN','1'],['DEPT\\member','0']]);
});

test('prepare.cmd initializes the current layout and preserves application data on rerun',{skip:process.platform!=='win32'},async t=>{
  const base=await temporary(t),id='vehicle-config';
  const portal=await release(base,'planhub',{'index.html':'portal','config/apps.json':JSON.stringify({groups:[{apps:[{id,enabled:true}]}]})});
  const app=await release(base,id,{'server.py':'# fixture','requirements.txt':''},{type:'service',healthPath:'/healthz'});
  const destination=path.join(base,'delivery'),runtime=path.join(base,'planhub-runtime');
  await buildDelivery([portal,app],destination,{complete:true,collectRuntime:fakeRuntime});
  function prepare(){
    const result=spawnSync('cmd.exe',['/d','/c','prepare.cmd'],{cwd:destination,encoding:'utf8',windowsHide:true,
      env:Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toUpperCase()!=='PSMODULEPATH'))});
    assert.equal(result.status,0,result.stderr||result.stdout);
  }
  prepare();
  for(const dir of ['config','database/vehicle-config','shared/原始销量'])assert.deepEqual(await readdir(path.join(runtime,dir)),[]);
  const logDirectory=path.join(runtime,'logs','deployment');
  const firstLogs=await readdir(logDirectory);
  assert.equal(firstLogs.length,1);
  const firstLog=await readFile(path.join(logDirectory,firstLogs[0]),'utf8');
  assert.match(firstLog,/prepare/i);
  assert.match(firstLog,/exitCode=0/i);
  const configFile=path.join(runtime,'config.json'),original=await readFile(configFile,'utf8');
  const settings=JSON.parse(original);
  for(const pathApi of [path.posix,path.win32]){
    const binding=(await loadRuntimeBindings(root))[id];
    const spec=containerSpec(id,binding,settings,{pathApi,runtime:'runtime'});
    assert.equal(spec.data,pathApi.join('runtime','database',id));
  }
  const marker=path.join(runtime,'database',id,'current.json');await writeFile(marker,'saved');
  prepare();
  assert.equal((await readdir(logDirectory)).length,2);
  assert.equal(await readFile(path.join(logDirectory,firstLogs[0]),'utf8'),firstLog);
  for(const secret of [settings.proxySecret,settings.sopSecret,settings.vehicleSecret])assert.ok(!firstLog.includes(secret));
  assert.equal(await readFile(configFile,'utf8'),original);
  assert.equal(await readFile(marker,'utf8'),'saved');
});

test('preview.cmd preserves the native preflight error and exit code even when runtime logs are inaccessible',{skip:process.platform!=='win32'},async t=>{
  const base=await temporary(t),delivery=path.join(base,'测试 交付包'),runtime=path.join(base,'planhub-runtime');
  const temp=path.join(base,'temporary'),diagnostic='旧服务切换前预检失败：EPERM native-owner.json';
  await mkdir(delivery);await mkdir(runtime);await mkdir(temp);
  for(const name of ['preview.cmd','deployment-log.ps1'])await cp(path.join(root,'deploy/windows',name),path.join(delivery,name));
  // A valid PowerShell fixture calls an actual native executable and fails before any worker is launched.
  await writeFile(path.join(delivery,'preview.ps1'),`\ufeffparam([string]$Action,[switch]$ReportBrowserUrl,[string]$UpdateMode)
if ($Action -ne 'Start' -or !$ReportBrowserUrl -or $UpdateMode -ne 'private-argument-value') {exit 43}
Write-Host '正在检查测试发布包'
& node.exe (Join-Path $PSScriptRoot 'fixture.mjs')
exit $LASTEXITCODE
`,'utf8');
  await writeFile(path.join(delivery,'fixture.mjs'),`console.log('native stdout marker');console.log('proxySecret=private-secret-value');console.error('${diagnostic}');process.exitCode=17;`);
  // Use a file in place of the logs directory so the fallback also works in an administrator session.
  await writeFile(path.join(runtime,'logs'),'preserve this file');
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!['PSMODULEPATH','TMP','TEMP'].includes(key.toUpperCase())));
  const result=spawnSync('cmd.exe',['/d','/c','preview.cmd -UpdateMode private-argument-value'],{
    cwd:delivery,env:{...env,TEMP:temp,TMP:temp,PRIVATE_LOG_TEST_TOKEN:'private-environment-value'},
    encoding:'utf8',input:'x\r\n',windowsHide:true,timeout:30000,
  });
  assert.equal(result.status,17,result.error?.message||result.stderr||result.stdout);
  const fallback=path.join(temp,'planhub-deployment-logs'),names=await readdir(fallback);
  assert.equal(names.length,1);
  const log=await readFile(path.join(fallback,names[0]),'utf8');
  for(const value of ['正在检查测试发布包','native stdout marker',diagnostic,'exitCode=17'])assert.ok(log.includes(value),`Missing ${value} in ${names[0]}`);
  assert.doesNotMatch(log,/private-(argument|environment|secret)-value/);
  assert.equal(await readFile(path.join(runtime,'logs'),'utf8'),'preserve this file');
});

test('publish batch menu 2 builds only the selected fixtures through the real delivery CLI',{skip:process.platform!=='win32'},async t=>{
  const base=await temporary(t),workspace=path.join(base,'按应用 打包');
  for(const item of ['发布应用.bat','scripts','deploy/windows','deploy/docker','deploy/Publish-App.ps1','deploy/Publish.Common.ps1',
    'deploy/App.Release.ps1','deploy/Sop.Release.ps1','deploy/Deployment.Common.ps1','deploy/New-AppRelease.ps1',
    'deploy/publish.example.json','integration/ports.json','docs/deployment.md']){
    await cp(path.join(root,item),path.join(workspace,item),{recursive:true});
  }
  // Suppress Explorer only in this isolated copy. The real BAT, logger and menu read stdin.
  await writeFile(path.join(workspace,'deploy/Publish.Common.ps1'),'\r\nfunction Open-PublishDeliveryFolder([string]$Path) {}\r\n',{flag:'a'});
  await mkdir(path.join(workspace,'portal/config'),{recursive:true});
  const apps=['leads','boutique','orderiq'].map(id=>({id,name:id,enabled:true}));
  await json(path.join(workspace,'portal/config/apps.json'),{groups:[{apps}]});
  const applications={};
  for(const id of ['leads','boutique'])applications[id]={kind:'release',releasePath:await dashboardRelease(base,id,id+' fixture')};
  await mkdir(path.join(workspace,'config.local'));
  const python=spawnSync('python',['-I','-B','-X','utf8','-c','import json,platform,sys;print(json.dumps([sys.executable,platform.python_version()]))'],{encoding:'utf8',windowsHide:true});
  assert.equal(python.status,0,python.error?.message||python.stderr);
  const [runtimePython,version]=JSON.parse(python.stdout);
  await json(path.join(workspace,'config.local/publish.json'),{applications,runtimePython});
  const reference='planhub-20261212-103232-831';
  await json(path.join(workspace,'config.local/publish-reference.json'),{
    schemaVersion:1,program:{folder:reference,contract:'old'},
    runtime:{folder:reference,python:version,versions:{},packages:{}},
  });
  const oldBatch=path.join(workspace,'staging','batch-'+'b'.repeat(32),'build');
  await mkdir(oldBatch,{recursive:true});
  await json(path.join(oldBatch,'config.json'),{});
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toUpperCase()!=='PSMODULEPATH'));
  const result=spawnSync('cmd.exe',['/d','/c','发布应用.bat'],{
    cwd:workspace,env,encoding:'utf8',input:'2\r\n3,2,3\r\nx\r\n',windowsHide:true,timeout:60000,
  });
  assert.equal(result.status,0,result.error?.message||result.stdout+result.stderr);
  const logs=path.join(workspace,'logs/publish');
  const log=await readFile(path.join(logs,(await readdir(logs))[0]),'utf8');
  for(const text of [result.stdout,log]){
    // Windows can expand the runner's short TEMP path in PowerShell output.
    assert.match(text,/历史暂存目录已清理：.*batch-b{32}/);
    assert.match(text,/本次暂存目录已清理：.*batch-[a-f0-9]{32}/);
    assert.ok(text.indexOf('历史暂存目录已清理')<text.indexOf('本次打包暂存目录'),text);
    assert.ok(text.includes(reference),text);
    assert.match(text,/leads .*openpyxl/);
    assert.match(text,/boutique .*openpyxl/);
    assert.match(text,/选 0 重打含环境整包/);
  }
  const output=path.join(workspace,'release'),folders=await readdir(output);
  assert.equal(folders.length,1);
  const {manifest}=await validateDelivery(path.join(output,folders[0]));
  assert.equal(manifest.selective,true);
  assert.deepEqual(manifest.applications,['leads','boutique']);
  assert.deepEqual(await readdir(path.join(workspace,'staging')),[]);

  // Hold the last rename for the whole retry window, then restart the BAT.
  const batchId='a'.repeat(32),batch=path.join(workspace,'staging','batch-'+batchId);
  const target=path.join(output,'planhub-20261215-131247-278');
  await mkdir(batch);
  let waited=0;
  await assert.rejects(buildDelivery([applications.leads.releasePath],target,{
    selective:true,withoutRuntime:true,root:workspace,batchId,
    renameOptions:{move:async ()=>{throw Object.assign(new Error('held'),{code:'EPERM'});},wait:async ms=>{waited+=ms;}}
  }),/held/);
  assert.equal(waited,30000);
  const pending=JSON.parse(await readFile(path.join(batch,'pending.json'),'utf8'));
  const temp=path.join(output,pending.output);
  assert.ok(!(await readdir(output)).includes(pending.destination));
  await validateDelivery(temp);
  const checksumFile=path.join(temp,'delivery.json'),original=await readFile(checksumFile);
  await writeFile(checksumFile,Buffer.concat([original,Buffer.from(' ')]));
  await assert.rejects(resumeDelivery(batchId,{root:workspace}),/清单已变化/);
  await writeFile(checksumFile,original);
  const page=path.join(temp,'releases/leads/payload/index.html');
  await writeFile(page,'invalid');
  await assert.rejects(resumeDelivery(batchId,{root:workspace}),/damaged|校验失败/);
  await writeFile(page,'leads fixture');
  const resumed=spawnSync('cmd.exe',['/d','/c','发布应用.bat'],{
    cwd:workspace,env,encoding:'utf8',input:'R\r\nx\r\n',windowsHide:true,timeout:60000,
  });
  assert.equal(resumed.status,0,resumed.error?.message||resumed.stdout+resumed.stderr);
  assert.match(resumed.stdout,/保留含恢复记录的暂存目录/);
  assert.match(resumed.stdout,/本次暂存目录已清理/);
  assert.match(resumed.stdout,/已完成目录改名/);
  assert.doesNotMatch(resumed.stdout,/正在打包：/);
  assert.match(resumed.stdout,/leads .*openpyxl/);
  assert.deepEqual((await validateDelivery(target)).manifest.applications,['leads']);
  assert.deepEqual(await readdir(path.join(workspace,'staging')),[]);
  assert.ok(!(await readdir(output)).includes(pending.output));
});

test('publish batch logs progress before exit, accepts menu input and preserves the native failure',{skip:process.platform!=='win32'},async t=>{
  const base=await temporary(t),workspace=path.join(base,'打包 测试');
  const logDirectory=path.join(workspace,'logs','publish');
  await mkdir(path.join(workspace,'deploy','windows'),{recursive:true});
  await cp(path.join(root,'发布应用.bat'),path.join(workspace,'发布应用.bat'));
  await cp(path.join(root,'deploy/windows/deployment-log.ps1'),path.join(workspace,'deploy/windows/deployment-log.ps1'));
  await writeFile(path.join(workspace,'deploy/Publish-App.ps1'),`\ufeffparam([string]$Version)
if ($Version -ne 'test version') {exit 41}
Write-Host '正在打包测试应用'
if ((Read-Host '选择打包方式') -ne '0') {exit 42}
& node.exe (Join-Path $PSScriptRoot 'build.mjs')
exit $LASTEXITCODE
`);
  await writeFile(path.join(workspace,'deploy/build.mjs'),`
import {readdir, readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
const directory='logs/publish';
const [name]=await readdir(directory);
const deadline=Date.now()+5000;
while (!(await readFile(directory+'/'+name,'utf8')).includes('正在打包测试应用')) {
  if (Date.now()>=deadline) throw new Error('No live publish progress');
  await delay(50);
}
console.error('子进程打包失败');
process.exitCode=17;
`);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toUpperCase()!=='PSMODULEPATH'));
  const result=spawnSync('cmd.exe',['/d','/c','发布应用.bat -Version "test version"'],{
    cwd:workspace,env,encoding:'utf8',input:'0\r\nx\r\n',windowsHide:true,timeout:30000,
  });
  assert.equal(result.status,17,result.error?.message||result.stdout+result.stderr);
  const names=await readdir(logDirectory);
  assert.equal(names.length,1);
  assert.match(names[0],/^\d{8}-\d{6}-\d{3}-publish-[0-9a-f]{8}\.log$/);
  const log=await readFile(path.join(logDirectory,names[0]),'utf8');
  assert.match(log,/\[\d{4}-\d{2}-\d{2}T[^\]]+\] .*正在打包测试应用/);
  assert.match(log,/子进程打包失败/);
  assert.match(log,/exitCode=17.*耗时/);
  assert.ok(result.stdout.includes(names[0]),result.stdout);
});

test('prepare creates the vehicle catalog inside the configured shared root without a duplicate private directory',{skip:process.platform!=='win32'},async t=>{
  const base=await temporary(t),app=await release(base,'vehicle-config',{'server.py':'# fixture only','requirements.txt':''},{type:'service',healthPath:'/healthz'});
  const portal=await release(base,'planhub',{'index.html':'portal','config/apps.json':'{"groups":[{"apps":[{"id":"vehicle-config","enabled":true}]}]}'});
  const destination=path.join(base,'delivery'),runtime=path.join(base,'planhub-runtime');
  await buildDelivery([portal,app],destination,{collectRuntime:fakeRuntime});
  await mkdir(runtime);await json(path.join(runtime,'config.json'),{...config,sharedDirectory:'business/shared'});
  const result=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(destination,'deploy.ps1'),'-Action','Prepare','-RuntimeDirectory',runtime],{encoding:'utf8',windowsHide:true,env:Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toUpperCase()!=='PSMODULEPATH'))});
  assert.equal(result.status,0,result.stderr||result.stdout);
  assert.deepEqual(await readdir(path.join(runtime,'business/shared/车型配置')),[]);
  assert.deepEqual(await readdir(path.join(runtime,'business/shared/原始销量')),[]);
  await assert.rejects(readdir(path.join(runtime,'data/vehicle-config')),/ENOENT/);
  const marker=path.join(runtime,'business/shared/车型配置/current.json');await writeFile(marker,'preserve existing catalog');
  const again=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(destination,'deploy.ps1'),'-Action','Prepare','-RuntimeDirectory',runtime],{encoding:'utf8',windowsHide:true,env:Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toUpperCase()!=='PSMODULEPATH'))});
  assert.equal(again.status,0,again.stderr||again.stdout);assert.equal(await readFile(marker,'utf8'),'preserve existing catalog');
});

test('Windows verifier compiles, initializes and accepts only domain employees',{skip:process.platform!=='win32'},()=>{
  const checks=String.raw`
    $ErrorActionPreference='Stop'
    . .\scripts\windows-entry.ps1 -Check
    if([PlanHubWindowsEntry]::Employee('OFFICE\employee7','office') -cne 'employee7'){throw 'Domain account'}
    if($null -ne [PlanHubWindowsEntry]::EmployeeReason('OFFICE\employee7','office')){throw 'Valid reason'}
    foreach($invalid in 'Other\employee7','OFFICE\LOCAL-DEBUG','employee7','OFFICE\','OFFICE\foo\admin'){
      if([PlanHubWindowsEntry]::Employee($invalid,'OFFICE')){throw $invalid}
    }
    if([PlanHubWindowsEntry]::EmployeeReason('Other\employee7','OFFICE') -cne 'domain_mismatch'){throw 'domain_mismatch'}
    if([PlanHubWindowsEntry]::EmployeeReason(($env:COMPUTERNAME+'\employee7'),'OFFICE') -cne 'local_machine_account'){throw 'local_machine_account'}
    if([PlanHubWindowsEntry]::EmployeeReason('employee7','OFFICE') -cne 'missing_domain_prefix'){throw 'missing_domain_prefix'}
    if([PlanHubWindowsEntry]::EmployeeReason('OFFICE\LOCAL-DEBUG','OFFICE') -cne 'reserved_account'){throw 'reserved_account'}
    if([PlanHubWindowsEntry]::EmployeeReason('OFFICE\foo\admin','OFFICE') -cne 'invalid_employee_format'){throw 'invalid_employee_format'}
    $verifier=[PlanHubWindowsEntry]::new('OFFICE')
    $verifier.Dispose()
  `;
  const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-Command',checks],{cwd:root,encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr||result.error?.message);
  const pipe=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',path.join(root,'scripts/windows-entry.ps1')],{cwd:root,encoding:'utf8',windowsHide:true,input:'OFFICE\n'+'a'.repeat(32)+' !!!invalid!!!\n',timeout:30000});
  assert.equal(pipe.status,0,pipe.stderr||pipe.error?.message);
  assert.equal(pipe.stdout.trim().split(/\r?\n/).join('|'),'READY|'+'a'.repeat(32)+' DENIED invalid_base64');
});
