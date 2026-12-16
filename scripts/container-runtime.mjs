// Container adapter for unchanged, independently validated application releases.
import path from 'node:path';
import {compileAppAccess,isAccount} from './app-access.mjs';
import {createAccessManager,vehicleHeaders,forecastHeaders} from './access-admin.mjs';
import crypto from 'node:crypto';
import http from 'node:http';
import {readFile,writeFile,mkdir,access} from 'node:fs/promises';
import {mirrorContainerLog} from './service-process.mjs';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {createServer,createRequestHandler,drainServer} from './dev-server.mjs';
import {Readable} from 'node:stream';
import {probeServiceHealth} from './health-check.mjs';
import {readRelease} from './release-validation.mjs';
import {validatePreviewConfig,startLocalPreviewPortal} from './local-preview-gateway.mjs';

export async function readJson(file){
  const contents=await readFile(file,'utf8');
  try{return JSON.parse(contents.replace(/^\uFEFF/,''));}
  catch{throw new Error('Invalid JSON in '+file);}
}
export function validateRuntime(config,{allowLegacyPreview=false,bindings}={}){
  const origin=new URL(config.publicOrigin);
  if(config.schemaVersion!==1||!['http:','https:'].includes(origin.protocol)||origin.origin!==config.publicOrigin||origin.hostname.endsWith('.invalid'))throw new Error('Set publicOrigin to the company gateway origin, without a path or trailing slash.');
  if(config.accountParentOrigin!=null){
    const parent=new URL(config.accountParentOrigin);
    if(!['https:','http:'].includes(parent.protocol)||parent.origin!==config.accountParentOrigin)throw new Error('accountParentOrigin must be an exact HTTP(S) origin.');
  }
  for(const key of ['proxySecret','sopSecret','vehicleSecret'])if(!/^[a-zA-Z0-9_-]{32,}$/.test(config[key]??''))throw new Error('Missing external secret: '+key);
  for(const key of ['sharedDirectory','quicklookSourceBase'])privatePath('/runtime',config[key]);
  if(config.databaseDirectory!==undefined)privatePath('/runtime',config.databaseDirectory);
  if(Object.hasOwn(config,'preview'))validatePreviewConfig(config,{allowLegacy:allowLegacyPreview});
  compileAppAccess(config,bindings);
  return config;
}
export function privatePath(root,value){
  if(typeof value!=='string'||!value||/[\\:]/.test(value)||path.posix.isAbsolute(value)||value.split('/').some(p=>!p||p==='.'||p==='..'||p.startsWith('.')))throw new Error('Runtime paths must be relative paths below the external runtime directory.');
  return path.posix.join(root,...value.split('/'));
}
function expand(value,tokens){
  const result=value.replace(/\{([A-Za-z]+)\}/g,(whole,key)=>tokens[key]??whole);
  if(/\{[A-Za-z]+\}/.test(result))throw new Error('Unknown runtime token: '+value);
  return result;
}
export function trustedActor(request,config){
  const raw=request.headers['x-planhub-key'],user=request.headers['x-planhub-user'];
  const supplied=Buffer.from(typeof raw==='string'?raw:''),expected=Buffer.from(config.proxySecret);
  if(supplied.length!==expected.length||!crypto.timingSafeEqual(supplied,expected))return null;
  if(!isAccount(user))return null;
  if(request.headers.host!==new URL(config.publicOrigin).host)return null;
  const names=request.rawHeaders?.filter((_,i)=>i%2===0).map(v=>v.toLowerCase())??[];
  if(['x-planhub-key','x-planhub-user','host'].some(name=>names.filter(n=>n===name).length>1))return null;
  return user;
}
function forecastSecret(config) {
  return crypto.createHmac('sha256',config.proxySecret).update('planhub/forecast/proxy/v1').digest('hex');
}

export function containerSpec(id,binding,config,{runtime='/runtime',payload='/app/release/payload',python='/usr/local/bin/python',pathApi=path.posix,vehicleBinding}={}){
  const localPath=value=>{privatePath('/runtime',value);return pathApi.join(runtime,...value.split('/'));};
  const shared=localPath(config.sharedDirectory);
  const database=localPath(config.databaseDirectory??'data');
  function dataPath(appId,appBinding){
    if(!config.databaseDirectory&&appBinding?.sharedDataDirectory!==undefined){
      privatePath('/runtime',appBinding.sharedDataDirectory);
      return pathApi.join(shared,...appBinding.sharedDataDirectory.split('/'));
    }
    return pathApi.join(database,appId);
  }
  const data=dataPath(id,binding);
  const vehicleData=dataPath('vehicle-config',vehicleBinding);
  const tokens={payload,data,database,shared,runtime,vehicleData,host:'127.0.0.1',port:String(binding.port),basePath:`/${id}/`,publicOrigin:config.publicOrigin,publicHost:new URL(config.publicOrigin).hostname};
  const args=(binding.arguments??[]).map(v=>expand(v,tokens));
  const env={...process.env,PYTHONDONTWRITEBYTECODE:'1',PYTHONIOENCODING:'utf-8',PYTHONUNBUFFERED:'1'};
  for(const key of Object.keys(env))if(/^(SOP_.*|ORDER_DASHBOARD_.*|DATA_QUICKLOOK_.*|SALES_FORECAST_.*|SHARED_DATA_ROOT|PLANHUB_DATA_ROOT|VEHICLE_CONFIG_.*|PYTHONPATH|PYTHONHOME|PLANHUB_PYTHON_APP_ROOT)$/.test(key))delete env[key];
  for(const [key,value] of Object.entries(binding.environment??{}))env[key]=expand(value,tokens);
  env.PLANHUB_APP_DATA_DIR=data;
  env.PLANHUB_APP_LOG_DIR=pathApi.join(runtime,'logs',id);
  if(id==='sop'){env.SOP_LOCAL_RELEASE_SECRET=config.sopSecret;env.SOP_PYTHON_PATH=python;env.SOP_LOG_DIR=pathApi.join(runtime,'logs','sop');}
  if(id==='vehicle-config')env.VEHICLE_CONFIG_PROXY_SECRET=config.vehicleSecret;
  if(id==='forecast'&&config.proxySecret)env.SALES_FORECAST_PROXY_SECRET=forecastSecret(config);
  if(id==='quicklook')env.DATA_QUICKLOOK_SOURCE_BASE=localPath(config.quicklookSourceBase);
  return {args,env,data,shared,vehicleRulesDb:pathApi.join(vehicleData,'rules','rules.sqlite3'),healthExpected:Object.fromEntries(Object.entries(binding.healthExpected??{}).map(([k,v])=>[k,typeof v==='string'?expand(v,tokens):v]))};
}
export async function checkService(id,binding,config){
  const headers={Host:new URL(config.publicOrigin).host};
  if(id==='sop')Object.assign(headers,{'X-SOP-Proxy-Key':config.sopSecret,'X-SOP-User':'health@planhub'});
  if(id==='planhub')Object.assign(headers,{'X-PlanHub-Key':config.proxySecret,'X-PlanHub-User':'health@planhub'});
  // Keep the public Host header on the loopback request, including in Windows preview.
  const fetcher=(url,{method,signal})=>new Promise((resolve,reject)=>{
    const request=http.request(url,{headers,method,signal},response=>{
      resolve({status:response.statusCode,body:Readable.toWeb(response)});
    });
    request.on('error',reject);
    request.end();
  });
  const head=binding.type!=='service';
  const result=await probeServiceHealth({
    ...binding,target:'http://127.0.0.1:'+binding.port,
    healthExpected:head||binding.healthText?undefined:containerSpec(id,binding,config).healthExpected
  },{fetcher,head});
  if(!result.ok){
    const reason=result.reason==='HTTP_ERROR'?'HTTP '+result.status:
      ['MISSING_HEALTH_KEYS','SERVICE_IDENTITY_MISMATCH'].includes(result.reason)?'health identity mismatch':result.reason;
    throw new Error(id+': '+reason);
  }
}
export function loadPortalAccess(payload,bindings,config,root){
  const directory=config.databaseDirectory??'data';
  privatePath('/runtime',directory);
  return createAccessManager(config,bindings,payload,path.join(root,directory));
}
function containerRoutes(bindings,config,appAccess,actor){
  const applications={};
  for(const [id,binding] of Object.entries(bindings)){
    if(['planhub','sop'].includes(id))continue;
    applications[id]={type:'proxy',get target(){return `http://127.0.0.1:${binding.port}`;},stripPrefix:binding.stripPrefix!==false,rootRoutes:[]};
    if(id==='vehicle-config'){
      const headers=vehicleHeaders(appAccess,config.vehicleSecret);
      applications[id].headersForRequest=req=>headers({portalActor:actor(req)});
    }
    if(id==='forecast'){
      const headers=forecastHeaders(appAccess,forecastSecret(config));
      applications[id].headersForRequest=req=>headers({portalActor:actor(req)});
    }
  }
  const sopProxy=bindings.sop?{get port(){return bindings.sop.port;},secret:config.sopSecret,user:req=>'b64:'+Buffer.from(actor(req),'utf8').toString('base64')}:null;
  return {applications,sopProxy};
}

// Standalone Windows preview only. The parent supplies a display filter, never
// a Windows principal. No control routes, writes, cookies or admin privileges.
function createFrameView({root,payload,bindings,runtime,appAccess,config}){
  const views=new Map();
  const visible=(view,id)=>appAccess.allows(view.account,id);
  const viewer={
    canManage:()=>false,allows:visible,
    registry(view,raw){
      const menu=appAccess.registry(view.account,raw);
      menu.platform.canManageAccess=false;
      if(!menu.groups.length)return menu;
      // Only mapped users need an opaque path. Never put an employee ID in URLs.
      // The current policy is checked again for every asset and API request.
      let key;
      const now=Date.now();
      for(const [id,row] of views){
        if(row.expires<=now)views.delete(id);
        else if(row.account===view.account)key=id;
      }
      if(!key){
        key=crypto.randomBytes(20).toString('hex');
        views.set(key,{account:view.account,expires:now+8*3600000});
      }
      menu.platform.accessScope=crypto.createHash('sha256').update(menu.platform.accessScope+key).digest('hex');
      for(const group of menu.groups)for(const app of group.apps)app.url='/frame-view/'+key+app.url;
      return menu;
    }
  };
  const {applications,sopProxy}=containerRoutes(bindings,config,viewer,()=> 'frame-viewer');
  const handler=createRequestHandler({
    root,portalRoot:payload,applications,sopProxy,appAccess:viewer,resolveActor:req=>req.frameView,
    runtime:runtime?.acceptRequest?{acceptRequest:runtime.acceptRequest}:null
  });
  return (req,res,display)=>{
    const deny=()=>{res.writeHead(403,{'PlanHub-Access-Denied':'1'});res.end();};
    if(req.url==='/config/apps.json'){
      if(!display){
        if(config.accountParentOrigin)res.setHeader('PlanHub-Account-Parent-Origin',config.accountParentOrigin);
        res.writeHead(204,{'PlanHub-Frame':'view'});return res.end();
      }
      if(display.length!==1||!/^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(display[0]))return deny();
      const account=display[0].toLowerCase();
      if(account==='local-debug')return deny();
      req.frameView={account};
    }else{
      const match=/^\/frame-view\/([a-f0-9]{40})(\/([a-z][a-z0-9-]*)\/.*)$/.exec(req.url);
      const view=match&&views.get(match[1]);
      if(!view||view.expires<=Date.now()||!visible(view,match[3])||
        !(Object.hasOwn(applications,match[3])||(match[3]==='sop'&&sopProxy)))return deny();
      // These applications compare their display identity with the parent
      // even for reads. Keep it distinct from the non-admin proxy actor.
      if(match[3]==='sop'||match[3]==='vehicle-config'){
        req.headers['sop-frame-identity']=encodeURIComponent(JSON.stringify({
          account:view.account,roleCode:'member',roleName:'成员'
        }));
      }
      req.frameView=view;
      req.url=match[2];
    }
    return handler(req,res);
  };
}

export function createContainerPortal(payload,bindings,config,{root='/runtime',runtime}={}){
  const appAccess=loadPortalAccess(payload,bindings,config,root);
  const {applications,sopProxy}=containerRoutes(bindings,config,appAccess,req=>req.portalActor);
  const portal=createServer({
    root,portalRoot:payload,applications,sopProxy,runtime,appAccess,localPreview:!!config.preview,splitPreview:config.preview?.mode==='direct',
    resolveActor:request=>trustedActor(request,config),accountParentOrigin:config.accountParentOrigin
  });
  if(config.preview?.mode==='direct' && config.windowsPreviewDomain!==undefined){
    // This handler only has the static shell. No application mounts or controls.
    portal.serveShell=createRequestHandler({root,portalRoot:payload});
    portal.serveFrame=createFrameView({root,payload,bindings,runtime,appAccess,config});
  }
  return portal;
}
export function releaseSopGateway(spec,publicOrigin){
  return {base_path:'/sop',public_origin:publicOrigin,proxy_secret_env:'SOP_LOCAL_RELEASE_SECRET',allow_writes:true,data_dir:spec.data,source_dir:path.join(spec.shared,'订单汇总'),vehicle_rules_db:spec.vehicleRulesDb,plan_file:path.join(spec.shared,'SOP计划/SOP计划维护.xlsx')};
}

export async function runContainer(id,{appRoot='/app',runtime='/runtime'}={}){
  const config=validateRuntime(await readJson(path.join(runtime,'config.json'))),bindings=await readJson(path.join(appRoot,'bindings.json')),binding=bindings[id];
  if(!binding)throw new Error('Unknown container application: '+id);
  const release=await readRelease(path.join(appRoot,'release'),id);
  if(binding.type!==release.manifest.type)throw new Error('Release type differs from the container binding');
  if(binding.type==='static'){
    let server=id==='planhub'?createContainerPortal(release.payload,bindings,config):createServer({root:runtime,portalRoot:release.payload,applications:{}});
    if(id==='planhub'&&Object.hasOwn(config,'preview'))server=await startLocalPreviewPortal(server,config,{port:binding.port});
    else await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(binding.port,id==='planhub'?'0.0.0.0':'127.0.0.1',resolve);});
    const stop=()=>{void drainServer(server);};
    process.on('SIGTERM',stop);process.on('SIGINT',stop);
    server.once('close',()=>{process.off('SIGTERM',stop);process.off('SIGINT',stop);});
    return server;
  }
  const spec=containerSpec(id,binding,config,{runtime,payload:release.payload,vehicleBinding:bindings['vehicle-config']});
  await mkdir(spec.data,{recursive:true});
  if(id==='sop'){
    await access(spec.vehicleRulesDb);
    await mkdir(path.join(runtime,'config'),{recursive:true});
    await writeFile(path.join(runtime,'config/sop-local.json'),JSON.stringify(releaseSopGateway(spec,config.publicOrigin)));
  }
  const directory=spec.env.PLANHUB_APP_LOG_DIR;
  const child=spawn('/usr/local/bin/python',spec.args,{cwd:release.payload,env:spec.env,stdio:['ignore','pipe','pipe']});
  try{
    mirrorContainerLog(child.stdout,process.stdout,path.join(directory,'stdout.log'));
    mirrorContainerLog(child.stderr,process.stderr,path.join(directory,'stderr.log'));
  }catch(error){child.kill();throw error;}
  child.once('error',error=>{console.error(error.message);process.exitCode=1;});
  child.once('exit',(code,signal)=>{process.exitCode=signal?1:(code??1);});
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>child.kill(signal));
  return child;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  try{
    const [mode,id]=process.argv.slice(2);
    if(mode==='check')await checkService(id,(await readJson('/app/bindings.json'))[id],validateRuntime(await readJson('/runtime/config.json')));
    else if(mode==='serve')await runContainer(id);
    else throw new Error('Use serve|check APP_ID');
  }catch(error){console.error(error.message);process.exitCode=1;}
}
