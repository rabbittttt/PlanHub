import {windowsAuth} from '../scripts/windows-entry.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,writeFile,rm,mkdir,readFile} from 'node:fs/promises';
import {createContainerPortal,validateRuntime} from '../scripts/container-runtime.mjs';
import {LOCAL_PREVIEW_ORIGIN,validatePreviewConfig,startLocalPreviewPortal} from '../scripts/local-preview-gateway.mjs';

const configuration=()=>({schemaVersion:1,publicOrigin:LOCAL_PREVIEW_ORIGIN,port:4173,listenAddress:'127.0.0.1',proxySecret:'a'.repeat(64),sopSecret:'b'.repeat(64),vehicleSecret:'c'.repeat(64),sharedDirectory:'shared',quicklookSourceBase:'shared',preview:{schemaVersion:1,user:'DEPT\\alice',sourceDirectory:'original-runtime',createdAt:'2026-11-13T00:00:00.000Z'}});
const listen=(server,port=0)=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>resolve(server.address().port));});
async function close(server){if(server.listening){server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}}
function request(port,{url='/',method='GET',headers={Host:'127.0.0.1:4173'},body}={}){
  return new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port,path:url,method,headers},res=>{const buffers=[];res.on('data',chunk=>buffers.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(buffers).toString('utf8')}));res.on('error',reject);});
    req.on('error',reject);req.end(body);
  });
}
async function fixture(t,config=configuration(),authenticate){
  const directory=await mkdtemp(path.join(os.tmpdir(),'planhub-preview-http-'));
  t.after(async()=>{assert.equal(path.dirname(directory),path.resolve(os.tmpdir()));assert.ok(path.basename(directory).startsWith('planhub-preview-http-'));await rm(directory,{recursive:true,force:true});});
  await writeFile(path.join(directory,'index.html'),'unchanged portal page');
  const calls=[];
  const upstream=http.createServer((req,res)=>{
    const buffers=[];req.on('data',chunk=>buffers.push(chunk));req.on('end',()=>{
      calls.push({path:req.url,method:req.method,headers:req.headers,body:Buffer.concat(buffers).toString('utf8')});
      res.writeHead(req.method==='POST'?201:200,{'Content-Type':'application/json','X-Frame-Options':'SAMEORIGIN','X-PlanHub-Key':config.proxySecret,'X-Config-Proxy-Key':config.vehicleSecret});
      res.end(JSON.stringify({ok:true,actor:req.headers['x-config-user']??null}));
    });
  });
  const backend=await listen(upstream);t.after(()=>close(upstream));
  const bindings={planhub:{port:4173},'vehicle-config':{port:backend,stripPrefix:true},sop:{port:backend}};
  if(config.preview.mode==='direct'){
    await mkdir(path.join(directory,'config'));
    const apps=['sop','vehicle-config'].map(id=>({id,name:id,url:'/'+id+'/',enabled:true,status:'ready'}));
    await writeFile(path.join(directory,'config/apps.json'),JSON.stringify({platform:{defaultApp:'home'},groups:[{apps}]}));
  }
  const authenticated=createContainerPortal(directory,bindings,config,{root:directory});
  const gateway=await startLocalPreviewPortal(authenticated,config,{authenticate,host:'127.0.0.1',port:0});t.after(()=>close(gateway));
  return {gateway,authenticated,port:gateway.address().port,calls,directory,config};
}

test('preview shutdown releases unused browser preconnections on both listeners',async t=>{
  const config=configuration();
  config.preview.mode='direct';
  const {gateway,authenticated,port}=await fixture(t,config);
  const sockets=[port,gateway.debugPort].map(p=>net.connect(p,'127.0.0.1'));
  try {
    await Promise.all(sockets.map(socket=>new Promise((resolve,reject)=>{
      socket.once('connect',resolve);
      socket.once('error',reject);
    })));
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Idle browser blocked shutdown')),3000);
      authenticated.once('close',()=>{clearTimeout(timer);resolve();});
      gateway.drainPreview();
    });
  } finally {
    for(const socket of sockets) socket.destroy();
  }
});

test('preview configuration is explicit, loopback-only and uses the actual launcher identity contract',()=>{
  const config=configuration();assert.equal(validateRuntime(config),config);assert.equal(validatePreviewConfig(config),config.preview);
  assert.equal(validatePreviewConfig({...config,preview:{...config.preview,user:'SID\\S-1-5-21-12345-1001'}}).user,'SID\\S-1-5-21-12345-1001');
  assert.equal(validatePreviewConfig({...config,preview:{...config.preview,user:'alice@dept.internal'}}).user,'alice@dept.internal');
  for(const invalid of [
    {...config,preview:null},{...config,preview:{...config.preview,schemaVersion:2}},
    {...config,publicOrigin:'http://localhost:4173'}, {...config,publicOrigin:'http://127.0.0.1:4173/'},
    {...config,publicOrigin:'https://127.0.0.1:4173'}, {...config,port:4174},
    {...config,port:'4173'}, {...config,listenAddress:'0.0.0.0'},
    {...config,preview:{...config.preview,user:'container-root'}},
    {...config,preview:{...config.preview,user:'DEPT\\alice\r\nInjected: true'}},
    {...config,preview:{...config.preview,user:'DEPT\\中文'}},
    {...config,preview:{...config.preview,sourceDirectory:''}},
    {...config,preview:{...config.preview,createdAt:'not-a-date'}},
  ])assert.throws(()=>validateRuntime(invalid));
});

test('legacy preview port is accepted only for controlled stop or migration',()=>{
  const legacy={...configuration(),publicOrigin:'http://127.0.0.1:4174',port:4174};
  assert.throws(()=>validateRuntime(legacy));
  assert.equal(validateRuntime(legacy,{allowLegacyPreview:true}),legacy);
  assert.throws(()=>validatePreviewConfig(legacy));
});

test('preview authorizes the launcher account even when browser headers claim another user',async t=>{
  const config=configuration();
  config.appAccess=[{accounts:[config.preview.user],apps:['vehicle-config']},{accounts:['DEPT\\bob'],apps:['sop']}];
  const f=await fixture(t,config);
  const headers={Host:'127.0.0.1:4173','X-PlanHub-User':'DEPT\\bob',
    'Sop-Frame-Identity':encodeURIComponent(JSON.stringify({account:'bob',roleCode:'admin'}))};
  assert.equal((await request(f.port,{url:'/sop/api/session',headers})).status,403);
  assert.equal(f.calls.length,0);
  const result=await request(f.port,{url:'/vehicle-config/',headers});
  assert.equal(result.status,200);
  assert.equal(JSON.parse(result.body).actor,config.preview.user);
  assert.equal(result.headers['cache-control'],'private, no-store');
});

test('preview streams requests through the authenticated portal and replaces all browser identity headers',async t=>{
  const f=await fixture(t);
  const page=await request(f.port);assert.equal(page.status,200);assert.equal(page.body,'unchanged portal page');
  const forged={Host:'127.0.0.1:4173',Origin:LOCAL_PREVIEW_ORIGIN,'Sec-Fetch-Site':'same-origin','Content-Type':'application/json','X-PlanHub-Key':'forged','X-PlanHub-User':'DEPT\\mallory','X-Config-User':'forged','X-Config-Proxy-Key':'forged','X-SOP-User':'forged','X-SOP-Proxy-Key':'forged','X-Forwarded-User':'forged',Forwarded:'for=attacker'};
  const body=JSON.stringify({text:'preserve original bytes 汉字',quantity:12});
  const identity=encodeURIComponent(JSON.stringify({account:'业务账号',roleCode:'0',roleName:'计划员'}));
  const result=await request(f.port,{method:'POST',url:'/vehicle-config/api/anything/nested?value=one%20two',headers:{...forged,'Sop-Frame-Identity':identity},body});
  assert.equal(result.status,201);assert.equal(JSON.parse(result.body).actor,'DEPT\\alice');
  const call=f.calls.at(-1);assert.equal(call.method,'POST');assert.equal(call.path,'/api/anything/nested?value=one%20two');assert.equal(call.body,body);
  assert.equal(call.headers.host,'127.0.0.1:4173');assert.equal(call.headers.origin,LOCAL_PREVIEW_ORIGIN);
  assert.equal(call.headers['sop-frame-identity'],identity);
  assert.equal(call.headers['x-config-user'],'DEPT\\alice');assert.equal(call.headers['x-config-proxy-key'],f.config.vehicleSecret);
  for(const header of ['x-planhub-key','x-planhub-user','x-sop-user','x-sop-proxy-key','x-forwarded-user','forwarded'])assert.equal(call.headers[header],undefined);
  for(const header of ['x-planhub-key','x-config-proxy-key','x-sop-proxy-key'])assert.equal(result.headers[header],undefined);
  assert.equal(result.headers['x-frame-options'],'SAMEORIGIN');
  assert.ok(!JSON.stringify(result).includes(f.config.proxySecret));assert.ok(!JSON.stringify(result).includes(f.config.vehicleSecret));
  await request(f.port,{url:'/sop/api/session',headers:forged});
  assert.equal(f.calls.at(-1).path,'/sop/api/session');assert.equal(f.calls.at(-1).headers['x-sop-proxy-key'],f.config.sopSecret);assert.equal(f.calls.at(-1).headers['x-sop-user'],'b64:'+Buffer.from('DEPT\\alice').toString('base64'));
});

test('preview rejects wrong Host, Origin, cross-site requests and duplicate routing headers before forwarding',async t=>{
  const f=await fixture(t),headers={Host:'127.0.0.1:4173'};
  for(const invalid of [
    {...headers,Host:'localhost:4173'}, {...headers,Host:'127.0.0.1:4174'},
    {...headers,Host:'attacker.internal'}, {...headers,Origin:'https://attacker.internal'},
    {...headers,Origin:'null'}, {...headers,Origin:'http://127.0.0.1:4175'},
    {...headers,'Sec-Fetch-Site':'cross-site'}, {...headers,'Sec-Fetch-Site':'cross-site, same-origin'},
    ['Host','127.0.0.1:4173','Host','127.0.0.1:4173'],
    ['Host','127.0.0.1:4173','Origin',LOCAL_PREVIEW_ORIGIN,'Origin',LOCAL_PREVIEW_ORIGIN],
  ])assert.equal((await request(f.port,{url:'/vehicle-config/healthz',headers:invalid})).status,403);
  assert.equal((await request(f.port,{url:'//attacker.internal/vehicle-config/healthz'})).status,403);
  assert.equal(f.calls.length,0);
});

test('the inner portal still requires authenticated headers, and a formal portal remains unchanged',async t=>{
  const f=await fixture(t),inner=f.authenticated.address().port;
  assert.equal((await request(inner)).status,403);
  assert.equal((await request(inner,{headers:{Host:'127.0.0.1:4173','X-PlanHub-Key':'forged','X-PlanHub-User':'DEPT\\mallory'}})).status,403);
  const formal={...f.config};delete formal.preview;
  const server=createContainerPortal(f.directory,{},formal);const port=await listen(server);t.after(()=>close(server));
  assert.equal((await request(port)).status,403);
  const headers={Host:'127.0.0.1:4173','X-PlanHub-Key':formal.proxySecret,'X-PlanHub-User':'u00001234'};
  for(const user of ['u00001234','DEPT\\alice','alice@dept.internal']){
    assert.equal((await request(port,{headers:{...headers,'X-PlanHub-User':user}})).status,200);
  }
  for(const invalid of [
    {...headers,'X-PlanHub-Key':'wrong'},{...headers,Host:'other.internal'},
    {...headers,'X-PlanHub-User':'user name'},{...headers,'X-PlanHub-User':'a'.repeat(101)},
  ])assert.equal((await request(port,{headers:invalid})).status,403);
  assert.equal((await request(inner,{url:'/sop/api/session',headers})).status,200);
  assert.equal(f.calls.at(-1).headers['x-sop-user'],'b64:'+Buffer.from('u00001234').toString('base64'));
});

test('closing preview closes its private authenticated listener; failed outer startup leaves no inner listener',async t=>{
  const f=await fixture(t),inner=f.authenticated.address().port;
  await close(f.gateway);assert.equal(f.authenticated.address(),null);
  const blocked=http.createServer((_req,res)=>res.end());const port=await listen(blocked);t.after(()=>close(blocked));
  const portal=createContainerPortal(f.directory,{},f.config);
  await assert.rejects(startLocalPreviewPortal(portal,f.config,{port,host:'127.0.0.1'}),/EADDRINUSE/);
  assert.equal(portal.address(),null);
  const closed=await new Promise(resolve=>{const socket=net.connect({host:'127.0.0.1',port:inner});socket.once('error',()=>resolve(true));socket.once('connect',()=>{socket.destroy();resolve(false);});});
  assert.equal(closed,true,'Private listener remained open');
});

test('native management stays on its own listener and the embedded portal requires an authenticated employee',async t=>{
  const config=configuration();
  config.preview.mode='direct';
  config.previewGatewayOrigin='https://workbench.internal';
  config.accessAdmins=['owner'];
  config.appAccess=[{accounts:['member','owner','local-debug'],apps:['sop','vehicle-config']}];
  const {port,gateway,calls,directory}=await fixture(t,config);
  const admin='/api/planhub/access', menu='/config/apps.json';
  const local='http://127.0.0.1:'+gateway.debugPort;
  const headers={Host:'workbench.internal','X-PlanHub-User':'DEPT\\owner','X-PlanHub-Key':config.proxySecret};
  const get=(url,extra={})=>request(port,{url,headers:{...headers,...extra}});
  const localMenu=await fetch(local+menu);
  assert.equal(localMenu.headers.get('PlanHub-Local-Preview'),'1');
  assert.equal((await localMenu.json()).platform.canManageAccess,true);
  const state=await (await fetch(local+admin)).json();
  assert.equal(state.protectedAdmin,'local-debug');
  assert.equal((await fetch(local+'/sop/',{headers:{'Sec-Fetch-Dest':'iframe'}})).status,200);
  assert.equal(calls.at(-1).headers['x-sop-admin'],'1');
  assert.equal((await request(port,{url:admin})).status,403);
  assert.equal((await get(admin,{'X-PlanHub-Key':'incorrect'})).status,403);
  assert.equal((await get(admin,{'X-PlanHub-User':'DEPT\\LOCAL-DEBUG'})).status,403);
  assert.equal((await get(admin,{'X-PlanHub-User':'member'})).status,403);
  const result=await get(menu);
  assert.equal(result.headers['planhub-account'],'owner');
  assert.equal(result.headers['planhub-local-preview'],undefined);
  assert.equal(JSON.parse(result.body).platform.canManageAccess,true);
  assert.equal((await get('/sop/',{'Sop-Frame-Identity':encodeURIComponent(JSON.stringify({account:'other'}))})).status,403);
  assert.equal((await get('/vehicle-config/',{'X-PlanHub-User':'member@dept.example'})).status,200);
  assert.equal(calls.at(-1).headers['x-config-user'],'member');
  assert.equal(calls.at(-1).headers['x-config-admin'],'0');
  const update=await fetch(local+admin,{method:'PUT',headers:{Origin:local,'Content-Type':'application/json'},
    body:JSON.stringify({revision:state.revision,members:state.members,admins:['member','local-debug']})});
  assert.equal(update.status,200);
  assert.deepEqual(JSON.parse(await readFile(path.join(directory,'data/planhub/access.json'),'utf8')).admins,['member']);
  assert.equal((await get(admin)).status,403);
  assert.equal((await get(admin,{'X-PlanHub-User':'member'})).status,200);
  assert.equal((await fetch(local+admin)).status,200);
});

test('Windows identity follows the browser through a pooled HTTP forwarder, never an upstream socket',async t=>{
  const config=configuration();
  config.preview.mode='direct';
  config.windowsPreviewDomain='EXAMPLE';
  config.previewGatewayOrigin='http://192.0.2.1:4173';
  config.accessAdmins=['manager'];
  config.appAccess=[{accounts:['manager','employee'],apps:['sop']},{accounts:['manager'],apps:['vehicle-config']}];
  let time=0;
  const active=new Set();
  const verifier={
    cancel:id=>active.delete(id),
    step:async(id,input)=>{
      if(input==='c3RhcnQ='){active.add(id);return ['CONTINUE','bmV4dA=='];}
      if(!active.delete(id))return ['DENIED'];
      return ['OK',input==='bQ=='?'manager':'employee'];
    }
  };
  const {port,gateway,calls}=await fixture(t,config,windowsAuth(verifier,config.previewGatewayOrigin,()=>time));
  const pool=new http.Agent({keepAlive:true,maxSockets:1});
  const sockets=new Set();
  const proxy=http.createServer((req,res)=>{
    const upstream=http.request({host:'127.0.0.1',port,method:req.method,path:req.url,agent:pool,
      headers:{...req.headers,host:'127.0.0.1:4173',connection:'keep-alive'}},incoming=>{
      sockets.add(incoming.socket);res.writeHead(incoming.statusCode,incoming.headers);incoming.pipe(res);
    });
    req.pipe(upstream);
  });
  const external=await listen(proxy);
  t.after(()=>{pool.destroy();return close(proxy);});
  const get=(url,headers={})=>request(external,{url,headers:{Host:'192.0.2.1:4173',...headers}});
  const menu='/config/apps.json',admin='/api/planhub/access';
  const cookie=reply=>reply.headers['set-cookie'][0].split(';')[0];
  const login={'X-PlanHub-Login':'windows'};
  const begin=async()=>cookie(await get(menu,{...login,Authorization:'Negotiate c3RhcnQ='}));
  const finish=async(round,proof)=>cookie(await get(menu,{...login,Cookie:round,Authorization:'Negotiate '+proof}));
  for(const path of ['/','/index.html?x=1',menu,admin,'/sop/','/vehicle-config/data','/favicon.ico']){
    const reply=await get(path);
    assert.equal(reply.status,['/','/index.html?x=1'].includes(path)?200:401,path);
    assert.equal(reply.headers['www-authenticate'],undefined);
  }
  assert.equal(calls.length,0);
  const iframe=await get(menu,{...login,'Sec-Fetch-Dest':'iframe'});
  assert.equal(iframe.status,401);
  assert.equal(iframe.headers['planhub-session'],'required');
  assert.equal(iframe.headers['www-authenticate'],undefined);
  assert.equal((await get(menu,login)).headers['www-authenticate'],'Negotiate');
  const first=await begin(),second=await begin();
  assert.notEqual(first,second);
  const manager={Cookie:await finish(first,'bQ==')};
  const other={Cookie:await finish(second,'ZQ=='),'X-SOP-Admin':'1','X-Config-Admin':'1'};
  assert.equal((await get(admin,manager)).status,200);
  assert.equal((await get(admin,other)).status,403);
  assert.equal((await get('/vehicle-config/',other)).status,403);
  assert.equal((await get('/vehicle-config/',manager)).status,200);
  assert.equal(calls.at(-1).headers['x-config-user'],'manager');
  assert.equal(calls.at(-1).headers.cookie,undefined);
  assert.equal(calls.at(-1).headers.authorization,undefined);
  assert.equal((await get(admin)).status,401);
  assert.equal((await get(menu,{'X-PlanHub-User':'manager','X-PlanHub-Key':config.proxySecret})).status,403);
  const result=await get(menu,other);
  assert.equal(result.headers['planhub-account'],'employee');
  assert.equal(JSON.parse(result.body).platform.canManageAccess,false);
  assert.equal((await get('/sop/',{...other,'Sop-Frame-Identity':encodeURIComponent(JSON.stringify({account:'manager'}))})).status,403);
  const post=origin=>request(external,{url:'/sop/save',method:'POST',headers:{...other,Origin:origin},body:'test'});
  assert.equal((await post('http://wrong.example')).status,403);
  assert.equal((await post(config.previewGatewayOrigin)).status,201);
  assert.equal(calls.at(-1).headers['x-sop-user'],'b64:'+Buffer.from('employee').toString('base64'));
  assert.equal(calls.at(-1).headers['x-sop-admin'],'0');
  assert.equal(calls.at(-1).headers.origin,config.publicOrigin);
  assert.equal((await fetch('http://127.0.0.1:'+gateway.debugPort+admin)).status,200);
  assert.equal(sockets.size,1);
  time=9*60*60*1000;
  assert.equal((await get(admin,manager)).status,401);
  const expired=await get(menu,manager);
  assert.equal(expired.status,401);
  assert.equal(expired.headers['www-authenticate'],undefined);
});

test('HIMA gateway supplies the signed-in employee for every request without a Windows login or preview cookie',async t=>{
  const config=configuration();
  config.preview.mode='direct';
  config.previewGatewayOrigin='https://workbench.internal';
  config.accountParentOrigin='https://manager.internal';
  config.accessAdmins=['owner'];
  config.appAccess=[{accounts:['member'],apps:['sop']}];
  const {port,calls}=await fixture(t,config,()=>assert.fail('Unexpected Windows authentication'));
  const send=(user,url,method='GET',payload)=>request(port,{
    url, method, body:payload&&JSON.stringify(payload),
    headers:{Host:'workbench.internal','X-PlanHub-Key':config.proxySecret,'X-PlanHub-User':user,
      'Sec-Fetch-Site':'same-origin',Origin:config.previewGatewayOrigin,'Content-Type':'application/json'}
  });
  const menu='/config/apps.json',admin='/api/planhub/access';
  const owner=await send('owner',menu);
  assert.equal(owner.status,200);
  assert.equal(owner.headers['www-authenticate'],undefined);
  assert.equal(owner.headers['set-cookie'],undefined);
  assert.equal(owner.headers['planhub-account'],'owner');
  assert.equal(owner.headers['planhub-account-parent-origin'],config.accountParentOrigin);
  assert.equal(JSON.parse(owner.body).platform.canManageAccess,true);
  const {revision,members}=JSON.parse((await send('owner',admin)).body);
  assert.equal((await send('member',admin,'PUT',{revision,members})).status,403);
  assert.equal((await send('member','/sop/save','POST',{value:1})).status,201);
  assert.equal(calls[0].headers['x-sop-admin'],'0');
  assert.equal((await send('owner',admin,'PUT',{revision,members:[]})).status,200);
  assert.equal((await send('member','/sop/save','POST',{value:2})).status,403);
  assert.equal(calls.length,1);
});

test('embedded Windows preview silently reuses a verified session for menus, permission changes and business writes',async t=>{
  const config=configuration();
  config.preview.mode='direct';
  config.previewGatewayOrigin='http://192.0.2.2:4173';
  config.windowsPreviewDomain='EXAMPLE';
  config.accountParentOrigin='http://parent.example';
  config.accessAdmins=['owner'];
  config.appAccess=[{accounts:['owner'],apps:['vehicle-config']},{accounts:['member'],apps:['sop']}];
  const verifier={step:async(id,input)=>['OK',input==='bQ=='?'owner':'member']};
  const {port,calls}=await fixture(t,config,windowsAuth(verifier,config.previewGatewayOrigin));
  const menu='/config/apps.json',admin='/api/planhub/access';
  const headers={Host:'192.0.2.2:4173','Sec-Fetch-Site':'same-origin','Sec-Fetch-Dest':'empty'};
  const get=(url,extra)=>request(port,{url,headers:{...headers,...extra}});
  const spoof={'X-PlanHub-Frame':'1','X-PlanHub-Display':'owner'};
  const guest=await get(menu,spoof);
  assert.equal(guest.status,401);
  assert.equal(guest.headers['www-authenticate'],undefined);
  assert.equal((await get('/frame-view/'+'a'.repeat(40)+'/sop/',spoof)).status,401);
  const login={'X-PlanHub-Login':'windows'};
  assert.equal((await get(menu,login)).headers['www-authenticate'],'Negotiate');
  async function signIn(proof,actor,isAdmin,path){
    const standalone=await get(menu,{...login,Authorization:'Negotiate '+proof});
    const session={Cookie:standalone.headers['set-cookie'][0].split(';')[0]};
    const reply=await get(menu,session);
    assert.equal(reply.status,200);
    assert.equal(reply.headers['www-authenticate'],undefined);
    assert.equal(reply.headers['planhub-account-parent-origin'],config.accountParentOrigin);
    assert.equal(reply.headers['planhub-account'],actor);
    const {platform,groups}=JSON.parse(reply.body);
    assert.equal(platform.canManageAccess,isAdmin);
    assert.deepEqual(groups[0].apps.map(app=>app.url),[path]);
    return session;
  }
  const owner=await signIn('bQ==','owner',true,'/vehicle-config/');
  const member=await signIn('ZQ==','member',false,'/sop/');
  const forged={...member,...spoof};
  assert.equal(JSON.parse((await get(menu,forged)).body).platform.canManageAccess,false);
  assert.equal((await get(admin,forged)).status,403);
  const write=(url,session,body,method='POST')=>request(port,{url,method,body:JSON.stringify(body),
    headers:{...headers,...session,'Content-Type':'application/json',Origin:config.previewGatewayOrigin}});
  assert.equal((await write('/vehicle-config/api/save',spoof,{})).status,401);
  assert.equal((await write('/vehicle-config/api/save',forged,{})).status,403);
  assert.equal(calls.length,0);
  assert.equal((await write('/vehicle-config/api/save',owner,{value:1})).status,201);
  assert.equal(calls.at(-1).headers['x-config-user'],'owner');
  assert.equal(calls.at(-1).headers['x-config-admin'],'1');
  assert.equal(calls.at(-1).headers.cookie,undefined);
  assert.equal((await write('/sop/save',member,{value:2})).status,201);
  assert.equal(calls.at(-1).headers['x-sop-admin'],'0');
  const listing=await get(admin,owner);
  assert.equal(listing.status,200);
  const {revision,members}=JSON.parse(listing.body);
  const update={revision,members:members.filter(row=>row.account!=='member')};
  assert.equal((await write(admin,forged,update,'PUT')).status,403);
  assert.equal((await write(admin,owner,update,'PUT')).status,200);
  assert.equal((await write('/sop/save',member,{})).status,403);
  assert.equal(calls.length,2);
});

test('HIMA handoff is opt-in, independent of Referer and separate from standalone Windows login',async t=>{
  const config=configuration();
  config.preview.mode='direct';
  config.previewGatewayOrigin='http://192.0.2.2:4173';
  config.windowsPreviewDomain='EXAMPLE';
  config.accountParentOrigin='http://manager.example';
  config.accessAdmins=['owner'];
  config.appAccess=[{accounts:['member','owner'],apps:['vehicle-config']},{accounts:['owner'],apps:['sop']}];
  const shell='<head><!--planhub-hima--></head>';
  const headers={Host:'192.0.2.2:4173'};
  const parent={...headers,Referer:config.accountParentOrigin+'/dashboard','Sec-Fetch-Dest':'iframe'};
  const verifier={step:()=>assert.fail('Unexpected Windows authentication')};
  const original=await fixture(t,config,windowsAuth(verifier,config.previewGatewayOrigin));
  await writeFile(path.join(original.directory,'index.html'),shell);
  assert.equal((await request(original.port,{headers:parent})).body,shell);
  const enabled={...config,himaPostMessage:true};
  assert.doesNotThrow(()=>validatePreviewConfig({...enabled,accountParentOrigin:null}));
  assert.doesNotThrow(()=>validateRuntime({...enabled,accountParentOrigin:'https://manager.example/home'}));
  assert.throws(()=>validatePreviewConfig({...enabled,windowsPreviewDomain:undefined}),/windowsPreviewDomain/);
  assert.throws(()=>validatePreviewConfig({...enabled,himaPostMessage:'true'}),/boolean/);
  const {port,directory,calls}=await fixture(t,enabled,windowsAuth(verifier,config.previewGatewayOrigin));
  await writeFile(path.join(directory,'index.html'),shell);
  const menu='/config/apps.json',admin='/api/planhub/access',handoff='/api/planhub/hima';
  const get=(url,extra)=>request(port,{url,headers:{...headers,...extra}});
  const write=(url,extra,method='POST',body)=>request(port,{url,method,body,
    headers:{...headers,Origin:config.previewGatewayOrigin,'Content-Type':'application/json',...extra}});
  for(const source of [{'Sec-Fetch-Dest':'document'},{...parent,'Sec-Fetch-Dest':'document'}])
    assert.equal((await get('/',source)).body,shell);
  const login=await get(menu,{'X-PlanHub-Login':'windows'});
  assert.equal(login.status,401);
  assert.equal(login.headers['www-authenticate'],'Negotiate');
  const open=async (source=parent)=>{
    const embedded=await get('/',source);
    assert.equal(embedded.headers['www-authenticate'],undefined);
    assert.equal(embedded.headers['set-cookie'],undefined);
    return embedded.body.match(/name="planhub-hima" content="([a-f0-9]{48})"/)[1];
  };
  // An HTTP intranet iframe can lack both Referer and Fetch Metadata.
  const ticket=await open({}),second=await open({'Sec-Fetch-Dest':'iframe','Sec-Fetch-User':'?1'});
  assert.notEqual(await open(),ticket);
  assert.equal((await get(menu)).status,401);
  assert.notEqual(ticket,second);
  const bind=(key,seq,account,extra)=>write(handoff,{'X-PlanHub-Hima-Ticket':key,'X-PlanHub-Hima-Sequence':seq,
    'X-PlanHub-Hima-Account':account,...extra});
  assert.equal((await bind(ticket,1,'owner',{Origin:'http://other.example'})).status,403);
  assert.equal((await bind('wrong',1,'owner')).status,403);
  assert.equal((await bind(ticket,1,'local-debug')).status,403);
  const signIn=async (key,seq,actor)=>{
    const reply=await bind(key,seq,actor);
    assert.equal(reply.status,200);
    const session={'X-PlanHub-Hima-Session':JSON.parse(reply.body).session};
    const registry=await get(menu,session);
    assert.equal(registry.headers['planhub-account'],actor);
    assert.equal(JSON.parse(registry.body).platform.canManageAccess,actor==='owner');
    const paths=JSON.parse(registry.headers['planhub-hima-paths']);
    return {session,paths,save:'/hima-apps/'+paths['vehicle-config']+'/vehicle-config/api/save'};
  };
  const owner=await signIn(ticket,2,'owner'),other=await signIn(second,1,'member');
  assert.notEqual(owner.save,other.save);
  assert.equal(other.paths.sop,undefined);
  assert.equal((await get(admin,other.session)).status,403);
  assert.equal((await get(admin,{'X-PlanHub-Hima-Session':owner.paths.sop})).status,403);
  assert.equal((await get(owner.save,{'Sec-Fetch-Dest':'document'})).status,403);
  assert.equal((await write(owner.save.replace('/vehicle-config/','/sop/'))).status,403);
  assert.equal((await write(owner.save,{Origin:config.accountParentOrigin})).status,403);
  assert.equal((await write(owner.save,{'Sop-Frame-Identity':encodeURIComponent(JSON.stringify({account:'member'}))})).status,403);
  const saved=await write(owner.save,{Cookie:'PlanHubWinSession=other',Referer:owner.save},'POST','{"update":1}');
  assert.equal(saved.status,201);
  assert.equal(calls[0].headers['x-config-user'],'owner');
  assert.equal(calls[0].headers['x-config-admin'],'1');
  assert.equal(calls[0].headers.cookie,undefined);
  assert.equal(calls[0].headers.referer,undefined);
  assert.equal(calls[0].path,'/api/save');
  assert.equal(calls[0].body,'{"update":1}');
  assert.equal((await write(other.save,{'X-Config-Admin':'1'})).status,201);
  assert.equal(calls[1].headers['x-config-admin'],'0');
  const {revision,members}=JSON.parse((await get(admin,owner.session)).body);
  const update=JSON.stringify({revision,members:members.filter(row=>row.account!=='member')});
  assert.equal((await write(admin,owner.session,'PUT',update)).status,200);
  assert.equal((await write(other.save)).status,403);
  const switched=await signIn(ticket,4,'member');
  assert.equal((await bind(ticket,3,'owner')).status,403);
  assert.equal((await get(admin,owner.session)).status,403);
  assert.equal((await write(owner.save)).status,403);
  assert.equal((await bind(ticket,5,'')).status,204);
  assert.equal((await get(menu,switched.session)).status,403);
  assert.equal((await write(handoff,{'X-PlanHub-Hima-Ticket':ticket},'DELETE')).status,204);
  assert.equal((await bind(ticket,6,'owner')).status,403);
  assert.equal((await get(menu)).status,401);
  assert.equal(calls.length,2);
});

test('windowsAuth returns retryable 401 on credential denial and logs redacted reasons',async()=>{
  const logs=[];
  const makeResponse=()=>{
    const headers=new Map();
    return {setHeader:(k,v)=>headers.set(k.toLowerCase(),v),headers};
  };
  const makeReq=(auth,cookie,dest='empty')=>({
    method:'GET',url:'/config/apps.json',
    headers:{'x-planhub-login':'windows','sec-fetch-dest':dest,...(auth?{authorization:auth}:{}),...(cookie?{cookie}:{})}
  });
  let mode='sspi';
  const worker={
    cancel(){},
    async step(){
      if(mode==='sspi')return ['DENIED','sspi_0x8009030c'];
      if(mode==='local')return ['DENIED','local_machine_account'];
      if(mode==='missing')return null;
      if(mode==='continue')return ['CONTINUE','dG9rZW4='];
      if(mode==='bad_employee')return ['OK','local-debug'];
      if(mode==='invalid_base64')return ['DENIED','invalid_base64'];
      if(mode==='domain_is_machine')return ['DENIED','domain_is_machine'];
      if(mode==='ok')return ['OK','employee7'];
      return ['DENIED','secret_account_should_not_log value'];
    }
  };
  const auth=windowsAuth(worker,'https://workbench.internal',()=>0,{log:line=>logs.push(line)});
  const secretToken='c2VjcmV0VG9rZW4=';
  const secretCookie='PlanHubWinRound=deadbeefcookie';
  const badScheme=makeResponse();
  assert.equal(await auth(makeReq('Basic '+secretToken),badScheme),403);
  assert.equal(badScheme.headers.get('www-authenticate'),undefined);
  const sspiRes=makeResponse();
  assert.equal(await auth(makeReq('Negotiate '+secretToken),sspiRes),401);
  assert.equal(sspiRes.headers.get('www-authenticate'),'Negotiate');
  assert.equal(sspiRes.headers.get('set-cookie'),undefined);
  mode='local';
  const localRes=makeResponse();
  assert.equal(await auth(makeReq('Negotiate '+secretToken,secretCookie),localRes),401);
  assert.equal(localRes.headers.get('www-authenticate'),'Negotiate');
  assert.match(localRes.headers.get('set-cookie'),/^PlanHubWinRound=; .*Max-Age=0$/);
  mode='missing';
  assert.equal(await auth(makeReq('Negotiate '+secretToken),makeResponse()),503);
  mode='bad_employee';
  const badEmpRes=makeResponse();
  assert.equal(await auth(makeReq('Negotiate '+secretToken),badEmpRes),401);
  assert.equal(badEmpRes.headers.get('www-authenticate'),'Negotiate');
  mode='invalid_base64';
  const badB64Res=makeResponse();
  assert.equal(await auth(makeReq('Negotiate '+secretToken,secretCookie),badB64Res),403);
  assert.equal(badB64Res.headers.get('www-authenticate'),undefined);
  assert.match(badB64Res.headers.get('set-cookie'),/^PlanHubWinRound=; .*Max-Age=0$/);
  mode='domain_is_machine';
  const domMachRes=makeResponse();
  assert.equal(await auth(makeReq('Negotiate '+secretToken),domMachRes),403);
  assert.equal(domMachRes.headers.get('www-authenticate'),undefined);
  mode='continue';
  let cookie;
  for(let i=0;i<5;i++){
    const res=makeResponse();
    const status=await auth(makeReq('Negotiate '+secretToken,cookie),res);
    if(i<4){
      assert.equal(status,401);
      cookie=res.headers.get('set-cookie').split(';',1)[0];
    }else assert.equal(status,403);
  }
  mode='ok';
  const okRes=makeResponse();
  assert.equal(await auth(makeReq('Negotiate '+secretToken),okRes),'employee7');
  assert.ok(okRes.headers.get('set-cookie').some(line=>/^PlanHubWinSession=[a-f0-9]{64};/.test(line)));
  assert.deepEqual(logs,[
    '[windows-auth] status=403 reason=bad_auth_scheme:basic phase=initial roundCookie=absent secureCookie=1 dest=empty',
    '[windows-auth] status=401 reason=sspi_0x8009030c phase=initial roundCookie=absent secureCookie=1 dest=empty',
    '[windows-auth] status=401 reason=local_machine_account phase=initial roundCookie=unknown secureCookie=1 dest=empty',
    '[windows-auth] status=503 reason=worker_unavailable phase=initial roundCookie=absent secureCookie=1 dest=empty',
    '[windows-auth] status=401 reason=invalid_employee phase=initial roundCookie=absent secureCookie=1 dest=empty',
    '[windows-auth] status=403 reason=invalid_base64 phase=initial roundCookie=unknown secureCookie=1 dest=empty',
    '[windows-auth] status=403 reason=domain_is_machine phase=initial roundCookie=absent secureCookie=1 dest=empty',
    '[windows-auth] status=403 reason=too_many_rounds phase=continue roundCookie=matched secureCookie=1 dest=empty'
  ]);
  for(const line of logs){
    assert.ok(!line.includes(secretToken));
    assert.ok(!line.includes('deadbeefcookie'));
    assert.ok(!line.includes('local-debug'));
    assert.ok(!line.includes('employee7'));
  }
});

test('Windows gateway logs redacted request rejection reasons',async t=>{
  const config=configuration();
  config.preview.mode='direct';
  config.previewGatewayOrigin='http://192.0.2.9:4173';
  config.windowsPreviewDomain='EXAMPLE';
  const {port}=await fixture(t,config,()=>401);
  const warnings=[];
  const original=console.warn;
  console.warn=(...args)=>warnings.push(args.join(' '));
  t.after(()=>{console.warn=original;});
  assert.equal((await request(port,{url:'/config/apps.json',headers:{Host:'evil.example'}})).status,403);
  assert.equal((await request(port,{url:'/config/apps.json',headers:{Host:'192.0.2.9:4173','X-PlanHub-User':'alice'}})).status,403);
  assert.equal((await request(port,{url:'/config/apps.json',headers:{Host:'192.0.2.9:4173',Origin:'http://evil.example'}})).status,403);
  const matched=warnings.filter(line=>line.startsWith('[windows-auth]'));
  assert.deepEqual(matched,[
    '[windows-auth] status=403 reason=%s method=%s host_mismatch GET',
    '[windows-auth] status=403 reason=%s method=%s forged_identity_headers GET',
    '[windows-auth] status=403 reason=%s method=%s origin_mismatch GET'
  ]);
  for(const line of matched){
    assert.ok(!line.includes('evil.example'));
    assert.ok(!line.includes('alice'));
  }
});
