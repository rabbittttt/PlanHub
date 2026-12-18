import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createContainerPortal,validateRuntime} from '../scripts/container-runtime.mjs';

const config={
  schemaVersion:1, publicOrigin:'https://portal.internal', sharedDirectory:'shared', quicklookSourceBase:'shared',
  proxySecret:'a'.repeat(64), sopSecret:'b'.repeat(64), vehicleSecret:'c'.repeat(64)
};
const alice='DEPT\\alice', bob='bob@corp.example', carol='DEPT\\carol';
const grants=[
  {accounts:[alice,bob,carol],apps:['orderiq']},
  {accounts:[alice],apps:['sop','home']},
  {accounts:['DEPT\\dave'],apps:['reports']}
];
const app=id=>({id,name:id,url:'/'+id+'/',enabled:true,status:'ready'});
const registry={
  platform:{name:'Fixture',defaultApp:'sop'},
  groups:[
    {id:'planning',name:'Planning',apps:[app('orderiq'),app('sop')]},
    {id:'static',name:'Static',apps:[app('reports')]}
  ]
};
const ids=menu=>menu.groups.flatMap(group=>group.apps.map(item=>item.id));

async function listen(t,server){
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  return server.address().port;
}

async function fixture(t,settings){
  const dir=await mkdtemp(path.join(os.tmpdir(),'planhub-access-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(path.join(dir,'config'));
  await writeFile(path.join(dir,'config/apps.json'),JSON.stringify(registry));
  await writeFile(path.join(dir,'index.html'),'portal');
  const calls=[];
  const backend=await listen(t,http.createServer((req,res)=>{
    calls.push([req.method,req.url]);
    req.resume();
    res.setHeader('Cache-Control','public, max-age=3600');
    res.end('fixture');
  }));
  const bindings={planhub:{type:'static'},orderiq:{type:'service',port:backend},
    sop:{type:'service',port:backend},reports:{type:'static',port:backend}};
  const port=await listen(t,createContainerPortal(dir,bindings,settings));
  const request=(actor,url='/config/apps.json',method='GET')=>new Promise((resolve,reject)=>{
    const headers={Host:'portal.internal','X-PlanHub-Key':config.proxySecret,'X-PlanHub-User':actor};
    const req=http.request({host:'127.0.0.1',port,path:url,method,headers},res=>{
      let body='';
      res.setEncoding('utf8');
      res.on('data',chunk=>{body+=chunk;});
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body}));
      res.on('error',reject);
    });
    req.on('error',reject);
    req.end(method==='POST'?'{}':undefined);
  });
  return {request,calls};
}

test('access lists merge for the authenticated account and expose only its menu',async t=>{
  const {request}=await fixture(t,{...config,appAccess:grants});
  const allowed=JSON.parse((await request('dept\\ALICE')).body);
  assert.deepEqual(ids(allowed),['orderiq','sop']);
  assert.equal(allowed.platform.defaultApp,'sop');
  assert.equal(allowed.platform.canAccessHome,true);
  const response=await request(bob.toUpperCase(),'/config/apps.json?v=1');
  assert.equal(response.status,200);
  assert.match(response.headers['cache-control'],/no-store/);
  assert.doesNotMatch(response.body,/alice|corp\.example|carol|dave|appAccess|accounts|"sop"|"reports"/i);
  const limited=JSON.parse(response.body);
  assert.deepEqual(ids(limited),['orderiq']);
  assert.equal(limited.platform.defaultApp,null);
  assert.equal(limited.platform.canAccessHome,false);
  assert.ok(limited.platform.accessScope);
  const sameRights=JSON.parse((await request(carol)).body);
  assert.deepEqual(ids(sameRights),ids(limited));
  assert.ok(sameRights.platform.accessScope);
  assert.notEqual(sameRights.platform.accessScope,limited.platform.accessScope);
  const head=await request(bob,'/config/apps.json','HEAD');
  assert.equal(head.status,200);
  assert.equal(head.body,'');
  assert.deepEqual(ids(JSON.parse((await request(alice)).body)),['orderiq','sop']);
});

test('revoking home changes the scope even when both the app list and default stay the same',async t=>{
  const before=await fixture(t,{...config,appAccess:grants});
  const after=await fixture(t,{...config,appAccess:[{accounts:[alice],apps:['orderiq','sop']}]});
  const first=JSON.parse((await before.request(alice)).body);
  const next=JSON.parse((await after.request(alice)).body);
  assert.deepEqual(first.groups,next.groups);
  assert.equal(first.platform.defaultApp,next.platform.defaultApp);
  assert.notEqual(first.platform.accessScope,next.platform.accessScope);
  assert.equal(next.platform.canAccessHome,false);
});

test('application permissions cover SOP, services and static releases before any upstream call',async t=>{
  const {request,calls}=await fixture(t,{...config,appAccess:grants});
  for(const [actor,url,method] of [
    [bob,'/sop/','GET'],[bob,'/sop/api/save','POST'],[bob,'/sop/api/download?month=1','GET'],
    [alice,'/reports/index.html','GET'],['OTHER\\alice','/orderiq/','HEAD'],
    ['alice','/orderiq/api/export','GET'],['DEPT\\dave','/orderiq/api/update','POST']
  ])assert.equal((await request(actor,url,method)).status,403,method+' '+url);
  assert.deepEqual(calls,[]);
  for(const response of [
    await request(alice,'/sop/api/save','POST'),
    await request(bob,'/orderiq/api/export'),
    await request('DEPT\\dave','/reports/')
  ]){
    assert.equal(response.status,200);
    const cache=response.headers['cache-control'];
    assert.match(cache,/\bprivate\b/i);
    assert.match(cache,/\bno-store\b/i);
    assert.doesNotMatch(cache,/public|max-age/i);
  }
  assert.deepEqual(calls,[['POST','/sop/api/save'],['GET','/api/export'],['GET','/']]);
});

test('missing policy retains old deployments; empty policy and unknown users have no grants',async t=>{
  const legacy=await fixture(t,config);
  assert.deepEqual(JSON.parse((await legacy.request(alice)).body),registry);
  assert.equal((await legacy.request(alice,'/reports/')).status,200);
  for(const appAccess of [[],grants]){
    const {request,calls}=await fixture(t,{...config,appAccess});
    const actor=appAccess.length?'OTHER\\alice':alice;
    assert.equal((await request(actor,'/')).status,200);
    const menu=JSON.parse((await request(actor)).body);
    assert.deepEqual(ids(menu),[]);
    assert.equal(menu.platform.defaultApp,null);
    assert.equal(menu.platform.canAccessHome,false);
    assert.equal((await request(actor,'/orderiq/')).status,403);
    assert.deepEqual(calls,[]);
  }
});

test('invalid grants fail validation and unbound apps fail at portal creation',()=>{
  const bindings={planhub:{type:'static'},orderiq:{type:'service',port:8767}};
  const valid={accounts:[alice],apps:['orderiq']};
  for(const appAccess of [null,{},[null],[{}],[{...valid,accounts:alice}],
    [{...valid,accounts:[]}],[{...valid,apps:[]}],[{...valid,other:true}],
    [{...valid,apps:['planhub']}],[{...valid,accounts:['*']}],[{...valid,apps:['*']}],
    [{accounts:[alice],apps:'orderiq'}],[{accounts:[42],apps:['orderiq']}],[{accounts:[alice],apps:[false]}]]){
    const invalid={...config,appAccess};
    assert.throws(()=>validateRuntime(invalid));
    assert.throws(()=>createContainerPortal('.',bindings,invalid));
  }
  const unpublished={...config,appAccess:[{accounts:[alice],apps:['missing']}]};
  assert.throws(()=>createContainerPortal('.',bindings,unpublished));
});
