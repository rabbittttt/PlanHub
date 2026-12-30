// Portal-owned integration metadata only; child source and responses remain unchanged.
import {lstat,readFile} from 'node:fs/promises';
import path from 'node:path';
import {HEALTH_PATH,STOP_PATH,validateVersionFiles} from './portal-instance.mjs';
import {readServicePorts} from './service-ports.mjs';

export const STATIC_MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
});

async function json(filename, fallback) {
  try {return JSON.parse((await readFile(filename,'utf8')).replace(/^\uFEFF/,''));}
  catch(error){if(error.code==='ENOENT')return fallback;throw error;}
}
function relativeFile(value) {
  return typeof value==='string' && value.length>0 && !value.includes('\\') && !value.includes(':') && !value.startsWith('/') && value.split('/').filter(Boolean).every(p=>p!=='.'&&p!=='..'&&!p.startsWith('.'));
}
// A probe is an explicit local endpoint, never an origin, query or traversal path.
function fixedProbePath(value) {
  return typeof value==='string' && /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/.test(value);
}
export function publicFile(app, relative) {
  return app.publicPaths.some(p=>p.endsWith('/')?relative.startsWith(p):relative===p);
}

async function selectStaticRoot(current, previous) {
  // An incomplete or inaccessible current directory still owns this application.
  try { await lstat(current); return current; }
  catch (error) { if (error.code !== 'ENOENT') return current; }

  try { if ((await lstat(previous)).isDirectory()) return previous; }
  catch (error) { if (error.code !== 'ENOENT') return previous; }
  return current;
}
// Only these reserved placeholders belong to the portal. Other braces belong to the app.
function expandServiceValue(value,bindings) {
  return value.replace(/\{(port|host|basePath|shared)\}/g,(whole,name)=>bindings[name]??whole);
}
function resolveSharedDataRoot(root, defaults, local, env) {
  const environmentRoot=typeof env.SHARED_DATA_ROOT==='string'&&!env.SHARED_DATA_ROOT.trim()?undefined:env.SHARED_DATA_ROOT;
  const value=environmentRoot ?? local.sharedDataRoot ?? defaults.sharedDataRoot;
  if(value===undefined)return null;
  if(typeof value!=='string'||!value.trim()||value.includes('\0'))throw new Error('sharedDataRoot 须为非空目录路径');
  return path.resolve(root,value);
}
export async function loadPersistentDataRoot(root,{env=process.env}={}) {
  const defaults=await json(path.join(root,'integration/apps.json'),{});
  const local=await json(path.join(root,'config.local/apps.json'),{});
  const value=env.PLANHUB_DATA_ROOT || local.dataRoot || defaults.dataRoot;
  if(value===undefined)return null;
  if(typeof value!=='string'||!value.trim()||value.includes('\0'))throw new Error('dataRoot 须为非空目录路径');
  return path.resolve(root,value);
}
export function developmentLogRoot(root,persistentRoot) {
  return path.join(persistentRoot??path.resolve(root,'..','工作台数据'),'logs');
}
export async function loadSharedDataRoot(root,{env=process.env}={}) {
  const defaults=await json(path.join(root,'integration/apps.json'),{});
  const local=await json(path.join(root,'config.local/apps.json'),{});
  return resolveSharedDataRoot(root,defaults,local,env);
}
function enabledIds(registry) {
  // Standalone integration fixtures may not have a portal registry.
  if (registry.groups === undefined) return null;
  return new Set(registry.groups.flatMap(group => group.apps).filter(app => app.enabled === true).map(app => app.id));
}

export async function isAppEnabled(root, id) {
  const registry = await json(path.join(root,'portal/config/apps.json'), {});
  return enabledIds(registry)?.has(id) ?? true;
}

export async function loadAppIntegrations(root,{env=process.env}={}) {
  const defaults=await json(path.join(root,'integration/apps.json'),{applications:{}});
  const local=await json(path.join(root,'config.local/apps.json'),{applications:{}});
  if(local.applications===undefined)local.applications={};
  const ports=readServicePorts(root,{optional:true});
  const sharedDataRoot=resolveSharedDataRoot(root,defaults,local,env);
  if(!defaults.applications||!local.applications)throw new Error('应用接入配置必须包含 applications');
  const persistentRoot=await loadPersistentDataRoot(root,{env});
  const registry=await json(path.join(root,'portal/config/apps.json'),{});
  const enabled=enabledIds(registry);
  const result={}; const routes=new Set();
  const published=Object.values(defaults.applications).some(app=>app.useReleaseContract)
    ? await json(path.join(root,'deploy/docker/bindings.json'),{}) : {};
  for(const [id,app] of Object.entries(defaults.applications)){
    if((enabled&&!enabled.has(id))||!app.useReleaseContract)continue;
    const contract=published[id];
    const healthKeys=contract?.healthKeys??Object.keys(contract?.healthExpected??{});
    if(contract?.type!=='service'||(!contract.healthText&&!healthKeys.length))
      throw new Error('缺少应用发布健康契约：'+id);
    Object.assign(app,{stripPrefix:contract.stripPrefix,healthPath:contract.healthPath,
      healthText:contract.healthText,healthTextMode:contract.healthTextMode,healthExpected:contract.healthExpected,healthKeys});
    if(contract.healthTimeoutMs!==undefined)app.healthTimeoutMs=contract.healthTimeoutMs;
  }
  for(const id of new Set([...Object.keys(defaults.applications),...Object.keys(local.applications)])) {
    if(!/^[a-z][a-z0-9-]*$/.test(id)||['sop','api','assets','config','css','js','home','data','scripts','services','deploy','logs','tests'].includes(id))throw new Error('无效或保留的接入 ID: '+id);
    if(enabled&&!enabled.has(id))continue;
    const override=local.applications[id];
    const app={...defaults.applications[id],...override};
    if(override&&!Object.hasOwn(override,'healthExpected')&&(override.healthText||
       (defaults.applications[id]?.useReleaseContract&&override.healthPath&&override.healthPath!==defaults.applications[id].healthPath))){
      delete app.healthExpected;
    }
    // Preserve partial legacy JSON overrides when defaults switch to a page marker.
    const pageDefault=defaults.applications[id]?.healthText;
    const ownKeys=override&&Object.hasOwn(override,'healthKeys');
    const ownPath=override&&Object.hasOwn(override,'healthPath');
    const pathOnlyLegacy=pageDefault&&ownPath&&!ownKeys&&override.healthPath!==defaults.applications[id].healthPath;
    if(override&&!Object.hasOwn(override,'healthText')&&(override.healthKeys?.length||pathOnlyLegacy)){
      delete app.healthText;
      const checks=defaults.applications[id]?.diagnosticChecks||[];
      if(pageDefault&&!ownPath){
        const matches=checks.filter(check=>override.healthKeys.every(key=>check.keys?.includes(key)));
        if(matches.length!==1)throw new Error('本机 JSON 健康检查需明确 healthPath: '+id);
        app.healthPath=matches[0].path;
      }
      if(pathOnlyLegacy){
        const matches=checks.filter(check=>check.path===override.healthPath);
        const inherited=matches.length===1?matches[0]:checks.length===1?checks[0]:null;
        if(!inherited)throw new Error('本机 JSON 健康检查需明确 healthKeys: '+id);
        app.healthKeys=inherited.keys;
      }
    }
    if(app.type==='static') {
      if(typeof app.root!=='string'||!app.root.trim()||!relativeFile(app.entry)||!Array.isArray(app.publicPaths)||!app.publicPaths.every(relativeFile)||!publicFile(app,app.entry))throw new Error('无效静态接入: '+id);
      app.root=path.resolve(root,app.root);
      if(override && Object.hasOwn(override,'root')) delete app.previousRoot;
      if(app.previousRoot !== undefined) {
        if(typeof app.previousRoot !== 'string' || !app.previousRoot.trim()) throw new Error('无效静态应用原目录: '+id);
        app.previousRoot=path.resolve(root,app.previousRoot);
        app.root=await selectStaticRoot(app.root,app.previousRoot);
      }
    } else if(app.type==='proxy') {
      if(typeof app.target==='string'&&app.target.includes('{port}')) {
        if(!ports||!Object.hasOwn(ports.applications,id))throw new Error('应用默认端口未登记到 integration/ports.json: '+id);
        app.target=app.target.replaceAll('{port}',String(ports.applications[id]));
      }
      const target=new URL(app.target);
      if(target.protocol!=='http:'||target.hostname!=='127.0.0.1'||target.username||target.password||target.pathname!=='/'||target.search||target.hash)throw new Error('本地代理只允许固定的 HTTP 回环服务: '+id);
      const bindings={port:target.port||'80',host:target.hostname,basePath:`/${id}/`,shared:sharedDataRoot};
      if(typeof app.stripPrefix!=='boolean'||!Array.isArray(app.rootRoutes)||!Array.isArray(app.healthKeys)||!app.healthKeys.every(k=>typeof k==='string'&&k.trim()))throw new Error('无效代理配置: '+id);
      const textMode=typeof app.healthText==='string'&&app.healthText.trim().length>0&&app.healthText.length<=200;
      if(app.healthExpected!==undefined&&(!app.healthExpected||Array.isArray(app.healthExpected)||typeof app.healthExpected!=='object'||!app.healthKeys.length||!Object.entries(app.healthExpected).every(([key,value])=>key.trim()&&['string','boolean','number'].includes(typeof value)&&(typeof value!=='number'||Number.isFinite(value)))))throw new Error('健康检查期望值须为 JSON 标量对象: '+id);
      if(app.healthExpected)app.healthExpected=Object.fromEntries(Object.entries(app.healthExpected).map(([key,value])=>[key,typeof value==='string'?expandServiceValue(value,bindings):value]));
      if(app.healthTextMode!==undefined&&!['exact','contains'].includes(app.healthTextMode))throw new Error('健康文本匹配方式须为 exact 或 contains: '+id);
      if(Boolean(app.healthKeys.length)===Boolean(textMode))throw new Error('健康检查须选择 JSON 字段或固定页面标记之一: '+id);
      if(app.healthTimeoutMs!==undefined&&(!Number.isInteger(app.healthTimeoutMs)||app.healthTimeoutMs<1000||app.healthTimeoutMs>10000))throw new Error('健康检查超时必须为1000–10000毫秒: '+id);
      if(!fixedProbePath(app.healthPath))throw new Error('健康检查路径必须为固定站内路径，如 /healthz 或 /api/health: '+id);
      if(app.diagnosticChecks!==undefined&&(!Array.isArray(app.diagnosticChecks)||app.diagnosticChecks.length>5||!app.diagnosticChecks.every(check=>check&&typeof check.name==='string'&&fixedProbePath(check.path)&&Array.isArray(check.keys)&&check.keys.length>0&&check.keys.every(k=>typeof k==='string'&&k.trim()))))throw new Error('无效只读接口诊断配置: '+id);
      for(const route of app.rootRoutes) {
        if(typeof route!=='string'||!/^\/api\/[a-z][a-z0-9-]*$/.test(route))throw new Error('代理接口必须逐项登记: '+id);
      }
      for(const route of app.rootRoutes){if(routes.has(route))throw new Error('根接口路由冲突: '+route);routes.add(route);}
      if(app.start){
        if(typeof app.start.cwd!=='string'||typeof app.start.command!=='string'||!Array.isArray(app.start.args)||!app.start.args.every(a=>typeof a==='string'))throw new Error('无效独立服务启动参数: '+id);
        validateVersionFiles(id,app.start.versionFiles);
        if(app.start.env!==undefined){
          if(!app.start.env||typeof app.start.env!=='object'||Array.isArray(app.start.env))throw new Error('环境变量须为字符串键值对象: '+id);
          const keys=new Set();
          for(const [key,value] of Object.entries(app.start.env)){
            if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)||['__PROTO__','CONSTRUCTOR','PROTOTYPE'].includes(key.toUpperCase())||keys.has(key.toUpperCase())||typeof value!=='string'||value.includes('\0'))throw new Error('无效或重复的服务环境变量: '+id);
            keys.add(key.toUpperCase());
          }
        }
        app.start={...app.start,cwd:path.resolve(root,app.start.cwd),command:path.resolve(root,app.start.command),
          args:app.start.args.map(value=>expandServiceValue(value,bindings)),
          ...(app.start.env===undefined?{}:{env:Object.fromEntries(Object.entries(app.start.env).map(([key,value])=>[key,expandServiceValue(value,bindings)]))})};
        if(persistentRoot){
          const serviceEnv=app.start.env??{};
          for(const key of Object.keys(serviceEnv)){
            if(['PLANHUB_DATA_ROOT','PLANHUB_APP_DATA_DIR'].includes(key.toUpperCase()))delete serviceEnv[key];
          }
          if(['orderiq','forecast','quicklook','vehicle-config'].includes(id)){
            serviceEnv.ORDER_SOURCE_MODE=serviceEnv.ORDER_SOURCE_MODE?.trim()||env.ORDER_SOURCE_MODE?.trim()||'auto';
            serviceEnv.ORDER_PREPROCESS_DB=env.ORDER_PREPROCESS_DB||path.join(persistentRoot,'database','order-preprocess','order-preprocess.sqlite3');
          }
          app.start.env={...serviceEnv,PLANHUB_DATA_ROOT:persistentRoot,PLANHUB_APP_DATA_DIR:path.join(persistentRoot,'database',id)};
        }
        if(sharedDataRoot){
          const serviceEnv={...app.start.env};
          for(const key of Object.keys(serviceEnv))if(key.toUpperCase()==='SHARED_DATA_ROOT'){
            if(serviceEnv[key]!==sharedDataRoot)throw new Error(id+': 请通过顶层 sharedDataRoot 统一设置共享目录，不在 start.env 重复配置');
            delete serviceEnv[key];
          }
          app.start.env={...serviceEnv,SHARED_DATA_ROOT:sharedDataRoot};
        }
      }
    } else throw new Error('未知接入类型: '+id);
    result[id]=app;
  }
  if([HEALTH_PATH,STOP_PATH].includes(registry.platform?.identityEndpoint))throw new Error('门户管理接口不能用作身份接口');
  if(routes.has(registry.platform?.identityEndpoint))throw new Error('业务根接口与门户身份接口冲突');
  return result;
}
