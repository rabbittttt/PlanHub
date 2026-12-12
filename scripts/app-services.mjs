import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnService,stopService} from './service-process.mjs';
import {loadPersistentDataRoot,developmentLogRoot} from './app-integrations.mjs';
import {probeServiceHealth} from './health-check.mjs';
import net from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {access,mkdir} from 'node:fs/promises';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');

// The application owns the meaning of its environment paths (usually relative to cwd).
export function serviceEnvironment(start, inherited=process.env) {
  const result={...inherited};
  for(const [key,value] of Object.entries({...start?.env,PYTHONDONTWRITEBYTECODE:'1',PYTHONIOENCODING:'utf-8',PYTHONUNBUFFERED:'1'})){
    // Windows treats names case-insensitively; remove inherited spelling before overriding.
    if(process.platform==='win32')for(const name of Object.keys(result))if(name.toUpperCase()===key.toUpperCase())delete result[name];
    result[key]=value;
  }
  return result;
}

export async function serviceHealthy(app) {
  return (await probeServiceHealth(app)).ok;
}
async function portFree(app) {
  const target=new URL(app.target);
  return new Promise(resolve=>{
    const server=net.createServer();
    server.once('error',()=>resolve(false));
    server.listen(Number(target.port||80),target.hostname,()=>server.close(()=>resolve(true)));
  });
}
// Keep slow imports from serializing every unrelated service. Give a single
// application a bounded deadline regardless of its per-request probe timeout.
export const START_CONCURRENCY=3;
export const START_TIMEOUT_MS=90000;

export async function startAppServices(applications,{root=ROOT,env=process.env,logRoot,signal}={}) {
  const children=[],failures=new Map();
  const services=Object.entries(applications).filter(([,app])=>app.type==='proxy');
  let stopped=false;
  const stop=()=>{stopped=true;return Promise.all(children.map(stopService));};
  signal?.addEventListener('abort',stop,{once:true});
  Object.defineProperties(stop,{
    failures:{get:()=>[...failures.values()]},
    failuresById:{get:()=>new Map(failures)},
    unavailableApps:{get:()=>services.filter(([,app])=>app.startupUnavailable).map(([id])=>id)}
  });
  for(const [,app] of services)app.startupUnavailable=true;
  let storage;
  async function launch([id,app]){
    const startedAt=Date.now();
    function fail(reason){
      app.startupUnavailable=true;
      if(signal?.aborted)return;
      const message=id+' 接入暂不可用：'+reason+'；后端 '+app.target+app.healthPath+'；共享目录 '+(env.SHARED_DATA_ROOT||'未指定')+'。详情可运行 npm run diagnose。';
      if(failures.get(id)!==message)console.warn(message);
      failures.set(id,message);
    }
    function ready(){
      app.startupUnavailable=false;
      failures.delete(id);
    }
    try {
      if(conflicts.has(new URL(app.target).origin))throw new Error('与其他服务的端口冲突');
      if(!app.start){
        if(!app.healthExpected||!Object.keys(app.healthExpected).length)throw new Error('外部管理的服务须配置 healthExpected 核对运行身份');
        // Revalidate identity before forwarding, including when an external
        // service arrives late. Concurrent requests share a single probe.
        let pending,nextRetry=0;
        async function check(){
          if(await serviceHealthy({...app,healthSignal:signal})&&!signal?.aborted&&!stopped){
            ready();
            return true;
          }
          fail('外部管理的服务未通过约定健康检查，请按原方式启动或修正配置');
          return false;
        }
        app.checkAvailability=async()=>{
          if(stopped||signal?.aborted||Date.now()<nextRetry)return false;
          if(!pending)pending=check().then(ok=>{
            nextRetry=ok?0:Date.now()+1000;
            return ok;
          }).finally(()=>{pending=null;});
          return pending;
        };
        pending=check().finally(()=>{pending=null;});
        if(await pending)console.log(id+': 使用显式配置的外部服务');
        return;
      }
      if(!await portFree(app))throw new Error('端口已被独立进程占用；本应用由门户管理，不自动复用。请按原启动方式停止旧服务后重启门户；不会终止未知进程');
      await access(app.start.command);await access(app.start.cwd);
      storage??=loadPersistentDataRoot(root,{env});
      const persistentRoot=await storage;
      const logDirectory=path.join(logRoot??developmentLogRoot(root,persistentRoot),id);
      const childEnv=serviceEnvironment(app.start,env);
      childEnv.PLANHUB_APP_LOG_DIR=logDirectory;
      if(persistentRoot&&app.start.env?.PLANHUB_APP_DATA_DIR)await mkdir(app.start.env.PLANHUB_APP_DATA_DIR,{recursive:true});
      if(signal?.aborted)return;
      const child=spawnService(app.start.command,app.start.args,{cwd:app.start.cwd,env:childEnv,logDirectory});
      children.push(child);
      const ended=new AbortController();
      const signals=[ended.signal,AbortSignal.timeout(START_TIMEOUT_MS)];
      if(signal)signals.push(signal);
      const healthSignal=AbortSignal.any(signals);
      const exited=()=>{
        ended.abort();
        if(!stopped&&!app.startupUnavailable&&!signal?.aborted){
          fail('服务已退出（'+new Date().toLocaleString('zh-CN')+'），请重启本地门户，日志：'+child.serviceLogs.stderr);
        }
      };
      child.once('error',exited);child.once('exit',exited);
      while(!healthSignal.aborted){
        if(await serviceHealthy({...app,healthSignal})&&!healthSignal.aborted){
          ready();
          console.log(id+': 已从独立项目启动（'+(Date.now()-startedAt)+' ms）；数据仍由原项目管理；日志：'+child.serviceLogs.stderr);
          return;
        }
        await delay(250,undefined,{signal:healthSignal}).catch(error=>{if(error.name!=='AbortError')throw error;});
      }
      await stopService(child);
      if(!signal?.aborted)fail('独立服务未通过健康检查，日志：'+child.serviceLogs.stderr);
    } catch(error) {
      fail(error.message);
    }
  }
  // Two bindings for a port must never race to claim the same process.
  const reserved=new Set(),conflicts=new Set();
  for(const [,app] of services){
    const target=new URL(app.target).origin;
    if(reserved.has(target))conflicts.add(target);
    reserved.add(target);
  }
  const queue=services.values();
  async function worker(){
    for(const entry of queue){
      if(signal?.aborted)return;
      await launch(entry);
    }
  }
  await Promise.all(Array.from({length:Math.min(services.length,START_CONCURRENCY)},worker));
  return stop;
}
