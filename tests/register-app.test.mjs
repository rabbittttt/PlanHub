import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rename,rm,lstat,copyFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {planRegistration,applyRegistration} from '../scripts/register-app.mjs';
import {loadAppIntegrations} from '../scripts/app-integrations.mjs';
import {createServer} from '../scripts/dev-server.mjs';
import {createServer as httpServer} from 'node:http';
import {checkService} from '../scripts/container-runtime.mjs';
import {loadRuntimeBindings} from '../scripts/service-ports.mjs';
const json=value=>JSON.stringify(value,null,2)+'\n';
async function fixture(t){
  const base=await mkdtemp(path.join(os.tmpdir(),'registration-test-'));
  t.after(()=>{assert.equal(path.dirname(base),os.tmpdir());return rm(base,{recursive:true,force:true});});
  const root=path.join(base,'workspace','portal');
  for(const name of ['portal/config','config.local','integration','deploy'])await mkdir(path.join(root,name),{recursive:true});
  const release=path.join(root,'../sample/dist');await mkdir(path.join(release,'assets'),{recursive:true});
  await writeFile(path.join(release,'report.html'),'<script src="./assets/app.js"></script>');
  await writeFile(path.join(release,'assets/app.js'),'window.report="unchanged";');
  await writeFile(path.join(root,'../runtime.exe'),'not executed');
  const registry={platform:{name:'test'},groups:[{id:'operations',name:'existing',apps:[{id:'old',name:'保留',url:'/old/',icon:'users',enabled:true,status:'pending',order:10}]}]};
  await writeFile(path.join(root,'portal/config/apps.json'),json(registry));
  await writeFile(path.join(root,'integration/apps.json'),json({applications:{}}));
  await writeFile(path.join(root,'config.local/apps.json'),json({applications:{old:{type:'static',root:'../old',entry:'index.html',publicPaths:['index.html']}}}));
  return {base,root,release,registry};
}
const input={id:'sample',name:'测试网页',type:'static',root:'../sample/dist',entry:'report.html',publicPaths:['report.html','assets/']};
const dynamic={id:'sample',name:'动态网页',type:'proxy',port:9881,stripPrefix:true,healthPath:'/healthz',healthKeys:['ok'],start:{cwd:'../sample',command:'../runtime.exe',args:['server.py'],env:{PUBLIC_PREFIX:'/sample/'}}};
async function readJson(root,file){return JSON.parse(await readFile(path.join(root,file),'utf8'));}

test('one registration updates navigation and local bindings, retains unrelated entries and backs up originals',async t=>{
  const f=await fixture(t),before=await readFile(path.join(f.root,'portal/config/apps.json'),'utf8');
  const childBefore=await readFile(path.join(f.release,'report.html'));
  const plan=await planRegistration(f.root,input);
  assert.equal(await readFile(path.join(f.root,'portal/config/apps.json'),'utf8'),before,'planning is read-only');
  const result=await applyRegistration(plan);
  const registry=await readJson(f.root,'portal/config/apps.json');
  assert.deepEqual(registry.groups[0].apps[0],f.registry.groups[0].apps[0]);
  assert.equal(registry.groups[0].apps[1].status,'ready');
  const local=await readJson(f.root,'config.local/apps.json');
  assert.equal(local.applications.old.root,'../old');assert.equal(local.applications.sample.root,'../sample/dist');
  await assert.rejects(lstat(path.join(f.root,'deploy/config.local.json')),/ENOENT/);
  assert.equal(await readFile(path.join(f.root,result.backup,'0.before.json'),'utf8'),before);
  assert.equal((await readJson(f.root,result.backup+'/transaction.json')).files.length,2);
  assert.deepEqual(await readFile(path.join(f.release,'report.html')),childBefore);
  await assert.rejects(lstat(path.join(f.root,'config.local/register-app.lock')),/ENOENT/);
});

test('registered static page survives moving the workspace and serves original bytes only',async t=>{
  const f=await fixture(t);await applyRegistration(await planRegistration(f.root,input));
  const moved=path.join(f.base,'moved workspace');await rename(path.dirname(f.root),moved);
  const root=path.join(moved,'portal'),applications=await loadAppIntegrations(root);
  assert.equal(applications.sample.root,path.join(moved,'sample/dist'));
  const server=createServer({root,applications});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  const origin='http://127.0.0.1:'+server.address().port;
  assert.equal(await(await fetch(origin+'/sample/')).text(),'<script src="./assets/app.js"></script>');
  assert.equal(await(await fetch(origin+'/sample/assets/app.js')).text(),'window.report="unchanged";');
  assert.equal((await fetch(origin+'/sample/private.xlsx')).status,404);
});

test('invalid and private static assets never alter the current configuration',async t=>{
  const f=await fixture(t),before=await readFile(path.join(f.root,'portal/config/apps.json'),'utf8');
  await writeFile(path.join(f.release,'private.xlsx'),'business data');
  for(const invalid of [{...input,entry:'../outside.html'},{...input,publicPaths:['report.html','private.xlsx']},{...input,publicPaths:['assets']},{...input,entry:'missing.html',publicPaths:['missing.html']},{...input,id:'api'}])await assert.rejects(planRegistration(f.root,invalid));
  assert.equal(await readFile(path.join(f.root,'portal/config/apps.json'),'utf8'),before);
  await assert.rejects(lstat(path.join(f.root,'deploy/config.local.json')),/ENOENT/);
});

test('updating a registered app requires explicit replace and removes obsolete static mapping',async t=>{
  const f=await fixture(t);await applyRegistration(await planRegistration(f.root,input));
  await assert.rejects(planRegistration(f.root,dynamic),/replace/);
  await applyRegistration(await planRegistration(f.root,{...dynamic,replace:true}));
  const registry=await readJson(f.root,'portal/config/apps.json');
  assert.equal(registry.groups[0].apps.filter(a=>a.id==='sample').length,1);
  assert.equal(registry.groups[0].apps.find(a=>a.id==='sample').status,'pending');
  await assert.rejects(lstat(path.join(f.root,'deploy/config.local.json')),/ENOENT/);
  const app=(await loadAppIntegrations(f.root)).sample;
  assert.equal(app.type,'proxy');assert.equal(app.target,'http://127.0.0.1:9881');assert.deepEqual(app.rootRoutes,[]);
  assert.equal(app.start.env.PUBLIC_PREFIX,'/sample/');
});

test('dynamic registration validates health path, arguments, env and conflicting ports without starting a process',async t=>{
  const f=await fixture(t);
  await applyRegistration(await planRegistration(f.root,dynamic));
  await assert.rejects(planRegistration(f.root,{...dynamic,id:'another'}),/端口/);
  for(const invalid of [{...dynamic,id:'other',port:0},{...dynamic,id:'other',port:9882,healthPath:'/../private'},{...dynamic,id:'other',port:9882,start:{...dynamic.start,args:'server.py'}},{...dynamic,id:'other',port:9882,start:{...dynamic.start,env:{PATH:55}}}])await assert.rejects(planRegistration(f.root,invalid));
});

test('concurrent configuration edits are preserved instead of overwritten',async t=>{
  const f=await fixture(t),plan=await planRegistration(f.root,input);
  const filename=path.join(f.root,'config.local/apps.json'),changed=json({applications:{},another:'concurrent edit'});
  await writeFile(filename,changed);
  await assert.rejects(applyRegistration(plan),/其他操作/);
  assert.equal(await readFile(filename,'utf8'),changed);
  assert.equal((await readJson(f.root,'portal/config/apps.json')).groups[0].apps.length,1);
  await assert.rejects(lstat(path.join(f.root,'config.local/register-app.lock')),/ENOENT/);
});

test('both dashboards use the same release contracts for development and publication',async t=>{
  const source=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
  const {root}=await fixture(t);
  await mkdir(path.join(root,'deploy/docker'));
  for(const file of ['integration/apps.json','integration/ports.json','deploy/docker/bindings.json','portal/config/apps.json']){
    await copyFile(path.join(source,file),path.join(root,file));
  }
  const registry=await readJson(root,'portal/config/apps.json');
  const defaults=await readJson(root,'integration/apps.json');
  const profiles=await readJson(source,'deploy/publish.example.json');
  const dev=await loadAppIntegrations(root,{env:{}});
  const published=await loadRuntimeBindings(root);
  for(const [id,name,entry] of [['leads','声量线索','serve_leads_dashboard.py'],['boutique','精品附件','serve_boutique_dashboard.py']]){
    const app=registry.groups.flatMap(g=>g.apps).find(a=>a.id===id);
    assert.equal(app.name,name);assert.equal(app.status,'ready');assert.equal(app.url,'/'+id+'/');
    const definition=defaults.applications[id];
    assert.equal(definition.useReleaseContract,true);
    assert.equal(dev[id].type,'proxy');
    assert.equal(definition.start.cwd,'../'+name);
    assert.deepEqual(definition.start.args,['-B',entry,'--port','{port}']);
    assert.deepEqual(definition.standalone.entries,[entry]);
    const profile=profiles.applications[id];
    assert.equal(profile.kind,'release');
    assert.equal(profile.sourceRoot,definition.start.cwd);
    assert.equal(profile.build.command,definition.start.command);
    assert.deepEqual(profile.build.args,['-B','scripts/build_release.py','--version','{version}','--destination','{output}']);
    assert.equal(published[id].type,'service');
    assert.equal(dev[id].target,'http://127.0.0.1:'+published[id].port);
    for(const binding of [dev[id],published[id]]){
      assert.equal(binding.stripPrefix,true);
      assert.equal(binding.healthPath,'/healthz');
    }
  }
  for(const bindings of [dev,published]){
    assert.equal(bindings.leads.healthText,'ok');
    assert.deepEqual(bindings.boutique.healthExpected,{ok:true,app:'boutique'});
  }
});

test('dynamic registration stores a single portal port and expands public prefix identity after a target override',async t=>{
  const f=await fixture(t);
  const supplied={...dynamic,start:{...dynamic.start,args:['server.py','--port','9881','--public-prefix','{basePath}'],env:{PUBLIC_PREFIX:'{basePath}',OTHER_VALUE:'{businessValue}'}},healthExpected:{prefix:'{basePath}'}};
  const beforeArgs=[...supplied.start.args];
  await applyRegistration(await planRegistration(f.root,supplied));
  const local=await readJson(f.root,'config.local/apps.json');
  assert.deepEqual(local.applications.sample.start.args,['server.py','--port','{port}','--public-prefix','{basePath}']);
  assert.equal(local.applications.sample.start.env.PUBLIC_PREFIX,'{basePath}');
  assert.deepEqual(supplied.start.args,beforeArgs,'Registration must not rewrite caller data');
  local.applications.sample.target='http://127.0.0.1:9883';
  await writeFile(path.join(f.root,'config.local/apps.json'),json(local));
  const effective=(await loadAppIntegrations(f.root)).sample;
  assert.deepEqual(effective.start.args,['server.py','--port','9883','--public-prefix','/sample/']);
  assert.equal(effective.start.env.PUBLIC_PREFIX,'/sample/');
  assert.equal(effective.start.env.OTHER_VALUE,'{businessValue}');
  assert.deepEqual(effective.healthExpected,{prefix:'/sample/'});
});

test('registration normalizes known port flags, rejects conflicting ports and leaves custom CLI arguments alone',async t=>{
  const f=await fixture(t);
  for(const [args,expected] of [
    [['server.py','--port=9881'],['server.py','--port={port}']],
    [['server.py','--port','{port}'],['server.py','--port','{port}']],
    [['custom.exe','-listen','9881','--custom','{businessValue}'],['custom.exe','-listen','9881','--custom','{businessValue}']],
  ]){
    const plan=await planRegistration(f.root,{...dynamic,start:{...dynamic.start,args}});
    const saved=JSON.parse(plan.files.find(item=>item.file==='config.local/apps.json').content);
    assert.deepEqual(saved.applications.sample.start.args,expected);
  }
  for(const args of [['server.py','--port','9882'],['server.py','--port=9882'],['server.py','--port']]){
    await assert.rejects(planRegistration(f.root,{...dynamic,start:{...dynamic.start,args}}),/门户端口/);
  }
});

async function publicationFixture(t){
  const f=await fixture(t);
  await mkdir(path.join(f.root,'deploy/docker'));
  await writeFile(path.join(f.root,'integration/ports.json'),json({schemaVersion:1,portal:4173,applications:{old:8781}}));
  await writeFile(path.join(f.root,'deploy/docker/bindings.json'),json({planhub:{type:'static',healthPath:'/'}}));
  await writeFile(path.join(f.root,'deploy/publish.example.json'),json({applications:{planhub:{kind:'portal'},old:{kind:'static'}}}));
  return f;
}

test('registration prepares both sides for static pages and for a conversion to a service',async t=>{
  const {root}=await publicationFixture(t);
  await applyRegistration(await planRegistration(root,{...input,release:{}}));
  const initial=await loadRuntimeBindings(root);
  assert.deepEqual(initial.sample,{type:'static',healthPath:'/',stripPrefix:true,port:8782});
  await writeFile(path.join(root,'../sample/build.py'),'# fixture');
  const release={build:{args:['build.py','--out','{output}']},arguments:['{payload}/server.py','--port','{port}'],environment:{DATA:'{data}'}};
  const update={...dynamic,port:8782,healthKeys:[],healthText:'ok',release,replace:true};
  await assert.rejects(planRegistration(root,{...update,port:4173}),/port/i);
  await assert.rejects(planRegistration(root,{...update,release:{...release,build:{args:['missing.py','{output}']}}}),/ENOENT|构建脚本/);
  assert.deepEqual(await loadRuntimeBindings(root),initial);
  await applyRegistration(await planRegistration(root,update));
  const profiles=await readJson(root,'config.local/publish.json');
  assert.deepEqual(profiles.applications.old,{kind:'static'});
  assert.equal(profiles.applications.sample.build.command,'../runtime.exe');
  const bindings=await loadRuntimeBindings(root);
  assert.equal(bindings.sample.type,'service');
  assert.equal(bindings.sample.healthText,'ok');
  assert.deepEqual(bindings.sample.environment,{DATA:'{data}'});
  const dev=await readJson(root,'config.local/apps.json');
  assert.equal(dev.applications.sample.target,'http://127.0.0.1:{port}');
  assert.equal((await loadAppIntegrations(root)).sample.target,'http://127.0.0.1:8782');
});

test('both published health formats reject a different application response',async t=>{
  let body='ok';
  const server=httpServer((req,res)=>res.end(body));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const config={publicOrigin:'http://localhost',sharedDirectory:'shared'};
  const binding={type:'service',healthPath:'/healthz',port:server.address().port};
  const check=fields=>checkService('sample',{...binding,...fields},config);
  await check({healthText:'ok'});
  body='unavailable';await assert.rejects(check({healthText:'ok'}),/mismatch/);
  body='{"ok":true,"app":"sample"}';await check({healthKeys:['ok','app'],healthExpected:{app:'sample'}});
  await assert.rejects(check({healthKeys:['missing']}),/mismatch/);
  await assert.rejects(check({healthExpected:{app:'another'}}),/mismatch/);
});
