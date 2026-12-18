import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {createContainerPortal} from '../scripts/container-runtime.mjs';

const owner='DEPT\\owner', member='DEPT\\member', other='analyst@example.org';
const endpoint='/api/planhub/access', menu='/config/apps.json', origin='https://portal.internal';
const apps=[{id:'sop',name:'SOP'},{id:'reports',name:'Reports'}];
const row=(account,...apps)=>({account,apps});

async function listen(server){
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return server.address().port;
}

async function fixture(t,accessAdmins=[owner],seed=true){
  const tmp=await mkdtemp(path.join(os.tmpdir(),'planhub-admin-'));
  const root=path.join(tmp,'runtime'),payload=path.join(tmp,'payload');
  let portal,port;
  const service=http.createServer((req,res)=>res.end(req.url==='/sop/admin-check'?req.headers['x-sop-admin']:'ok'));
  async function close(server){
    if(server?.listening)await new Promise(resolve=>{server.closeAllConnections();server.close(resolve);});
  }
  t.after(async()=>{await close(portal);await close(service);await rm(tmp,{recursive:true,force:true});});
  const backend=await listen(service);
  const bindings={planhub:{type:'static'},sop:{type:'service',port:backend},reports:{type:'static',port:backend}};
  const config={
    schemaVersion:1,publicOrigin:origin,databaseDirectory:'database',sharedDirectory:'shared',quicklookSourceBase:'shared',
    proxySecret:'a'.repeat(64),sopSecret:'b'.repeat(64),vehicleSecret:'c'.repeat(64),
    accessAdmins,appAccess:[{accounts:[member,other],apps:['reports']},{accounts:[member],apps:['sop']}]
  };
  if(!seed)delete config.appAccess;
  const registry={platform:{name:'Portal',defaultApp:'home'},groups:[{id:'allapps',name:'Apps',
    apps:apps.map(app=>({...app,url:'/'+app.id+'/',enabled:true,status:'ready'}))}]};
  const settings=path.join(root,'config.json'),catalog=path.join(payload,'config/apps.json');
  await mkdir(path.dirname(catalog),{recursive:true});
  await mkdir(root);
  await writeFile(settings,JSON.stringify(config));
  await writeFile(catalog,JSON.stringify(registry));
  async function restart(){
    await close(portal);
    const saved=await readFile(settings,'utf8');
    assert.equal(saved,JSON.stringify(config));
    assert.equal(await readFile(catalog,'utf8'),JSON.stringify(registry));
    portal=createContainerPortal(payload,bindings,JSON.parse(saved),{root});
    port=await listen(portal);
  }
  await restart();
  function request(actor=owner,url=endpoint,body,extra={}){
    const headers={Host:'portal.internal','X-PlanHub-Key':config.proxySecret,'X-PlanHub-User':actor,
      ...(body!==undefined?{Origin:origin,'Content-Type':'application/json'}:{}),...extra};
    for(const key in headers)if(headers[key]===null)delete headers[key];
    return new Promise((resolve,reject)=>{
      const req=http.request({host:'127.0.0.1',port,path:url,method:body===undefined?'GET':'PUT',headers},res=>{
        let text='';
        res.setEncoding('utf8').on('data',chunk=>{text+=chunk;}).on('error',reject);
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));
      });
      req.on('error',reject);
      req.end(JSON.stringify(body));
    });
  }
  async function read(actor,url){
    const res=await request(actor,url);
    assert.equal(res.status,200);
    assert.match(res.headers['cache-control'],/no-store/);
    for(const key of ['proxySecret','sopSecret','vehicleSecret'])assert.ok(!res.text.includes(config[key]));
    return JSON.parse(res.text);
  }
  async function retire(id){
    delete bindings[id];
    const group=registry.groups[0];
    group.apps=group.apps.filter(app=>app.id!==id);
    await writeFile(catalog,JSON.stringify(registry));
    await restart();
  }
  return {request,read,restart,retire,file:path.join(root,'database','planhub','access.json')};
}

test('management is separate from app grants and never trusts a client-supplied role',async t=>{
  const {read,request}=await fixture(t);
  const adminMenu=await read(owner.toUpperCase(),menu);
  assert.equal(adminMenu.platform.canManageAccess,true);
  assert.deepEqual(adminMenu.groups,[]);
  assert.equal((await request(owner,'/sop/')).status,403);
  const state=await read();
  assert.ok(state.revision);
  assert.deepEqual(state.admins.map(a=>a.toLowerCase()),[owner.toLowerCase()]);
  assert.deepEqual(state.apps,[{id:'home',name:'工作台首页'},...apps]);
  assert.equal(state.members.length,2);
  assert.deepEqual(state.members.find(m=>m.account.toLowerCase()===member.toLowerCase()).apps.slice().sort(),['reports','sop']);
  const regular=await read(member,menu);
  assert.ok(!regular.platform.canManageAccess);
  assert.doesNotMatch(JSON.stringify(regular),/owner|analyst|accessAdmins|members/i);
  const claimed={'Sop-Frame-Identity':encodeURIComponent(JSON.stringify({account:owner,roleCode:'admin'}))};
  for(const actor of [member,'OTHER\\owner','local-debug']){
    for(const body of [undefined,{revision:state.revision,members:[]}]){
      const res=await request(actor,endpoint,body,claimed);
      assert.equal(res.status,403);
      assert.doesNotMatch(res.text,/owner|analyst|member/i);
    }
  }
  assert.equal((await read()).revision,state.revision);
});

test('home can be granted alone, persists after restart and never grants access to business data',async t=>{
  const {read,request,restart}=await fixture(t);
  const initial=await read();
  assert.equal((await read(owner,menu)).platform.canAccessHome,false);
  assert.equal((await read(member,menu)).platform.canAccessHome,false);
  const members=[row(member,'home')];
  assert.equal((await request(owner,endpoint,{revision:initial.revision,members})).status,200);
  await restart();
  const saved=await read();
  assert.deepEqual(saved.members,members);
  const home=await read(member,menu);
  assert.equal(home.platform.canAccessHome,true);
  assert.equal(home.platform.defaultApp,'home');
  assert.deepEqual(home.groups,[]);
  assert.equal((await request(member,'/sop/api/reconcile')).status,403);
  assert.equal((await request(owner,endpoint,{revision:saved.revision,members:[]})).status,200);
  assert.equal((await read(member,menu)).platform.canAccessHome,false);
});

test('declaring administrators on an old installation starts with an empty, editable list',async t=>{
  const {request,read,restart}=await fixture(t,[owner,other],false);
  const {revision,members}=await read();
  assert.deepEqual(members,[]);
  assert.equal((await request(member,'/reports/')).status,403);
  assert.equal((await request(owner,'/sop/')).status,403);
  const update={revision,members:[row(member,'reports')]};
  assert.equal((await request(other,endpoint,update)).status,200);
  await restart();
  assert.deepEqual((await read()).members,update.members);
  assert.equal((await request(member,'/reports/')).status,200);
  assert.equal((await request(member)).status,403);
});

test('an empty administrator list never grants management to the first visitor',async t=>{
  const {request,read}=await fixture(t,[]);
  assert.ok(!(await read(member,menu)).platform.canManageAccess);
  for(const body of [undefined,{members:[],admins:[member]}]){
    assert.ok([403,404].includes((await request(member,endpoint,body)).status));
  }
});

test('saving replaces grants immediately and survives restart without changing deployment settings',async t=>{
  const {request,read,restart}=await fixture(t);
  const before=await read(member,menu);
  const {revision}=await read();
  assert.equal((await request(member,'/reports/')).status,200);
  assert.equal((await request(other,'/sop/')).status,403);
  const saved=await request(owner,endpoint,{revision,members:[row(other,'sop')]});
  assert.equal(saved.status,200);
  const next=JSON.parse(saved.text);
  assert.notEqual(next.revision,revision);
  assert.deepEqual(next.members,[row(other,'sop')]);
  assert.deepEqual((await read(member,menu)).groups,[]);
  assert.notEqual((await read(member,menu)).platform.accessScope,before.platform.accessScope);
  assert.equal((await request(member,'/reports/')).status,403);
  assert.equal((await request(other,'/sop/')).status,200);
  await restart();
  assert.deepEqual((await read()).members,next.members);
  assert.equal((await request(member,'/reports/')).status,403);
  assert.equal((await request(other,'/sop/')).status,200);
  const clear=await request(owner,endpoint,{revision:(await read()).revision,members:[]});
  assert.equal(clear.status,200);
  await restart();
  assert.deepEqual((await read()).members,[]);
  assert.equal((await request(other,'/sop/')).status,403);
});

test('web administrators grant and revoke roles independently of apps, including after restart',async t=>{
  const {request,read,restart,file}=await fixture(t);
  const first=await read();
  // An older client only knows application permissions.
  assert.equal((await request(owner,endpoint,{revision:first.revision,members:first.members})).status,200);
  const legacy=JSON.parse(await readFile(file,'utf8'));
  assert.equal(legacy.schemaVersion,1);
  await restart();
  const current=await read();
  const update={revision:current.revision,members:current.members,admins:[owner,member,'role-only']};
  assert.equal((await request(member,endpoint,update)).status,403);
  assert.equal((await request(owner,endpoint,update)).status,200);
  assert.equal((await request(owner,endpoint,update)).status,409);
  assert.equal((await read(member,menu)).platform.canManageAccess,true);
  assert.deepEqual((await read('role-only',menu)).groups,[]);
  assert.deepEqual((await read('role-only')).admins,update.admins);
  const {revision,members}=await read(member);
  assert.deepEqual(members,first.members);
  assert.equal((await request(member,endpoint,{revision,members,admins:[member]})).status,200);
  assert.equal((await request(owner)).status,403);
  assert.equal((await request('role-only')).status,403);
  assert.equal((await read(owner,menu)).platform.canManageAccess,false);
  assert.equal((await request(member,endpoint,{revision:(await read(member)).revision,members})).status,200);
  await restart();
  assert.equal((await request(owner)).status,403);
  assert.deepEqual((await read(member)).admins,[member]);
  const record=JSON.parse(await readFile(file,'utf8'));
  assert.equal(record.updatedBy,member);
  assert.deepEqual(record.admins,[member]);
  assert.equal(record.schemaVersion,2);
  const removed=await request(member,endpoint,{revision:(await read(member)).revision,members,admins:[owner]});
  assert.deepEqual(JSON.parse(removed.text),{saved:true});
  assert.equal((await request(member)).status,403);
  assert.equal((await request(member,'/reports/')).status,200);
  assert.deepEqual((await read()).admins,[owner]);
});

test('invalid requests cannot change grants or the administrator list',async t=>{
  const {request,read}=await fixture(t);
  const original=await read(),revision=original.revision;
  const valid={revision,members:[row(other,'sop')]};
  for(const Origin of [null,'https://other.internal']){
    assert.equal((await request(owner,endpoint,valid,{Origin})).status,403);
  }
  assert.ok([400,415].includes((await request(owner,endpoint,valid,{'Content-Type':'text/plain'})).status));
  for(const body of [
    ...[[],null,owner,[owner,owner.toUpperCase()],[owner,'*'],[' bad'],[1]].map(admins=>({...valid,admins})),
    {...valid,accessAdmins:[other]},{revision,members:null},
    {revision,members:[{...row(other,'sop'),admin:true}]},
    {revision,members:[row(other,'sop'),row(other.toUpperCase(),'reports')]},
    ...[row(other),row('*','sop'),row(other,'unknown'),row(other,'planhub')].map(item=>({revision,members:[item]}))
  ])assert.equal((await request(owner,endpoint,body)).status,400,JSON.stringify(body));
  assert.deepEqual(await read(),original);
  assert.equal((await request(other)).status,403);
});

test('two saves from one revision cannot silently overwrite each other',async t=>{
  const {request,read,restart}=await fixture(t);
  const {revision}=await read();
  const choices=[[row(other,'sop')],[row(other,'reports')]];
  const results=await Promise.all(choices.map(members=>request(owner,endpoint,{revision,members})));
  assert.deepEqual(results.map(res=>res.status).sort(),[200,409]);
  const accepted=choices[results.findIndex(res=>res.status===200)];
  assert.deepEqual((await read()).members,accepted);
  assert.equal((await request(owner,endpoint,{revision,members:[]})).status,409);
  await restart();
  assert.deepEqual((await read()).members,accepted);
});

test('a failed replacement retains the current authorizations and revision',async t=>{
  const {request,read,file}=await fixture(t);
  const original=await read();
  const change={revision:original.revision,members:[row(other,'sop')],admins:[other]};
  // A directory at the destination makes rename fail even with elevated file permissions.
  await mkdir(file,{recursive:true});
  const failed=await request(owner,endpoint,change);
  assert.equal(failed.status,500);
  assert.ok(!failed.text.includes(file));
  assert.deepEqual(await read(),original);
  assert.equal((await request(member,'/reports/')).status,200);
  assert.equal((await request(other,'/sop/')).status,403);
  assert.deepEqual(await readdir(path.dirname(file)),['access.json']);
  await rm(file,{recursive:true});
  assert.equal((await request(owner,endpoint,change)).status,200);
});

test('an unreadable policy cannot revert to legacy unrestricted access',async t=>{
  const {request,restart,file}=await fixture(t,[],false);
  assert.equal((await request(member,'/reports/')).status,200);
  await mkdir(path.dirname(file),{recursive:true});
  for(const malformed of ['{','{}','{"schemaVersion":1,"members":null}',
    JSON.stringify({schemaVersion:2,members:[],admins:[]}),
    JSON.stringify({schemaVersion:2,members:[],admins:['*']}),
    JSON.stringify({schemaVersion:2,members:[]}),
    JSON.stringify({schemaVersion:1,members:[row('*','sop')]})]){
    await writeFile(file,malformed);
    await assert.rejects(restart);
    assert.equal(await readFile(file,'utf8'),malformed);
  }
  await writeFile(file,JSON.stringify({schemaVersion:1,members:[]}));
  await restart();
  assert.equal((await request(member,'/reports/')).status,403);
});

test('retiring a published app keeps other grants but bars new grants for the retired ID',async t=>{
  const {read,request,retire}=await fixture(t);
  const members=[row(owner,'sop','reports'),row(other,'reports')];
  const {revision}=await read();
  assert.equal((await request(owner,endpoint,{revision,members})).status,200);
  await retire('reports');
  const current=await read();
  assert.deepEqual(current.apps.map(app=>app.id),['home','sop']);
  assert.deepEqual(current.members,[row(owner,'sop')]);
  assert.deepEqual((await read(owner,menu)).groups.flatMap(group=>group.apps.map(app=>app.id)),['sop']);
  assert.deepEqual((await read(other,menu)).groups,[]);
  assert.equal((await request(owner,'/sop/')).status,200);
  assert.equal((await request(owner,endpoint,{revision:current.revision,members})).status,400);
  assert.deepEqual((await read()).members,current.members);
});

test('SOP receives the current portal role independently of app access', async t=>{
  const {request,read,restart}=await fixture(t);
  const role=()=>request(member,'/sop/admin-check',undefined,{'X-SOP-Admin':'1'});
  const setAdmins=async admins=>{
    const {revision,members}=await read();
    assert.equal((await request(owner,endpoint,{revision,members,admins})).status,200);
  };
  assert.equal((await request(owner,'/sop/admin-check')).status,403);
  assert.equal((await role()).text,'0');
  await setAdmins([owner,member]);
  assert.equal((await role()).text,'1');
  await setAdmins([owner]);
  assert.equal((await role()).text,'0');
  await restart();
  assert.equal((await role()).text,'0');
});
