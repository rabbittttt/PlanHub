import {createReadStream} from 'node:fs';
import {readFile,writeFile,mkdir,realpath,unlink,readdir,stat} from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import {fileURLToPath} from 'node:url';

export const HEALTH_PATH='/api/portal/health';
export const STOP_PATH='/api/portal/stop';
const UPDATE_PATH='/api/portal/update-applications';
const APP_ID='planhub-local-portal';
const SCRIPTS=path.dirname(fileURLToPath(import.meta.url));
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
export async function workspaceId(root){return hash(await realpath(root));}

async function sopBackendCode(sourceRoot){
  const files=['server.py'];
  async function visit(relative){
    for(const entry of await readdir(path.join(sourceRoot,relative),{withFileTypes:true})){
      const filename=path.join(relative,entry.name);
      if(entry.isDirectory())await visit(filename);
      else if(entry.isFile()&&entry.name.endsWith('.py'))files.push(filename);
    }
  }
  await visit('sop');
  files.sort();
  return Promise.all(files.map(async filename=>[
    filename.split(path.sep).join('/'),hash(await readFile(path.join(sourceRoot,filename)))
  ]));
}

// Fingerprint only the code used by the dev service. Publishing helpers
// need not invalidate a healthy local instance.
const DEV_MODULES=[
  'start-local','dev-sop','dev-server','app-access','access-admin','app-integrations','app-services','portal-instance',
  'sop-python','health-check','service-process','service-ports','proxy-request'
];

export function validateVersionFiles(id,files=[]) {
  if(!Array.isArray(files)||files.some(file=>typeof file!=='string'||!file.trim()||
    path.isAbsolute(file)||file.split(/[\\/]/).includes('..'))){
    throw new Error(id+' 的 start.versionFiles 应为相对于 cwd 的文件路径数组');
  }
}

async function managedCode(id,start) {
  const files=start.versionFiles??[];
  validateVersionFiles(id,files);
  // Only declared files and the launch script. Do not walk sibling projects,
  // data directories, virtual environments or network shares.
  const entry=start.args.find(arg=>!arg.startsWith('-')&&/\.(?:py|[cm]?js)$/i.test(arg));
  const names=new Set(entry?[entry,...files]:files);
  const results=[];
  for(const name of names){
    const filename=path.resolve(start.cwd,name);
    try {
      const directory=await realpath(start.cwd);
      const relative=path.relative(directory,await realpath(filename));
      if(path.isAbsolute(relative)||relative==='..'||relative.startsWith('..'+path.sep)||!(await stat(filename)).isFile()){
        throw new Error('版本文件须是启动目录内的普通文件');
      }
      const digest=crypto.createHash('sha256');
      for await(const chunk of createReadStream(filename))digest.update(chunk);
      results.push([name,digest.digest('hex')]);
    } catch(error) {
      // Missing application inputs must not prevent other applications starting.
      // Never silently reuse a process when we cannot identify the code.
      console.warn(id+' 无法核对版本文件 '+name+'（'+(error.code||error.message)+'）');
      results.push([name,crypto.randomUUID()]);
    }
  }
  return [id,results];
}

export async function developmentCode(applications){
  const portal=await Promise.all(DEV_MODULES.map(async name=>hash(await readFile(path.join(SCRIPTS,name+'.mjs')))));
  const managed=await Promise.all(Object.entries(applications).filter(([,app])=>app.type==='proxy'&&app.start)
    .map(([id,app])=>managedCode(id,app.start)));
  return {portal,managed};
}

export async function configurationId(settings,applications,python,initialCode){
  const code=initialCode??await developmentCode(applications);
  const backendCode=settings.sourceRoot?await sopBackendCode(settings.sourceRoot):null;
  return hash(JSON.stringify({settings,applications,python,code,backendCode}));
}
export async function probePortal(port){
  try {
    const response=await fetch('http://127.0.0.1:'+port+HEALTH_PATH,{redirect:'error',signal:AbortSignal.timeout(1000)});
    if(!response.ok){await response.arrayBuffer();return null;}
    const data=await response.json();
    return data?.appId===APP_ID&&data.protocol===1&&Number.isInteger(data.pid)&&data.pid>0&&data.port===port&&typeof data.instanceId==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(data.instanceId)&&typeof data.workspaceId==='string'&&typeof data.configId==='string'?data:null;
  }catch{return null;}
}
function recordPath(root,port,instanceId){return path.join(root,'runtime','portal-instances',port+'-'+instanceId+'.json');}
export async function createPortalInstance(root,port,configId){
  const identity={appId:APP_ID,protocol:1,pid:process.pid,port,workspaceId:await workspaceId(root),configId,instanceId:crypto.randomUUID()};
  const token=crypto.randomBytes(32).toString('hex');
  return {identity,token,stop:null};
}
export async function registerPortal(root,runtime){
  const filename=recordPath(root,runtime.identity.port,runtime.identity.instanceId);
  await mkdir(path.dirname(filename),{recursive:true});
  await writeFile(filename,JSON.stringify({...runtime.identity,token:runtime.token}),{mode:0o600});
}
export async function unregisterPortal(root,runtime){
  const filename=recordPath(root,runtime.identity.port,runtime.identity.instanceId);
  try{const record=JSON.parse(await readFile(filename,'utf8'));if(record.instanceId===runtime.identity.instanceId)await unlink(filename);}
  catch(error){if(error.code!=='ENOENT')console.warn('无法清理门户实例记录：'+error.message);}
}
export function handlePortalControl(request,response,runtime,pathname){
  const update=pathname===UPDATE_PATH&&typeof runtime?.update==='function';
  if(!runtime||(!update&&![HEALTH_PATH,STOP_PATH].includes(pathname)))return false;
  const json=(status,value)=>{const body=Buffer.from(JSON.stringify(value));response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Content-Length':body.length,'X-Content-Type-Options':'nosniff'});response.end(request.method==='HEAD'?undefined:body);};
  const host=request.headers.host;
  const hosts=new Set(['127.0.0.1:'+runtime.identity.port,'localhost:'+runtime.identity.port]);
  if(runtime.identity.port===80){hosts.add('127.0.0.1');hosts.add('localhost');}
  if(!hosts.has(host)||(request.headers.origin&&request.headers.origin!=='http://'+host)){json(403,{error:'Local origin required'});return true;}
  if(pathname===HEALTH_PATH){if(!['GET','HEAD'].includes(request.method)){json(405,{error:'Method not allowed'});return true;}json(200,runtime.identity);return true;}
  if(request.method!=='POST'){json(405,{error:'Method not allowed'});return true;}
  const supplied=request.headers['x-planhub-control'];
  const valid=typeof supplied==='string'&&Buffer.byteLength(supplied)===Buffer.byteLength(runtime.token)&&crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(runtime.token));
  if(request.socket.remoteAddress!=='127.0.0.1'||!valid){json(403,{error:'Local control token required'});return true;}
  if(runtime.updating){json(409,{error:'应用正在切换，请等待本次更新完成。'});return true;}
  if(update){
    if(!/^[1-9]\d{0,3}$/.test(request.headers['content-length'])||Number(request.headers['content-length'])>1024){
      request.resume();json(400,{error:'Invalid update request'});return true;
    }
    void serveUpdate(request,response,runtime);
    return true;
  }
  if(!runtime.stop){json(503,{error:'Portal is not ready'});return true;}
  json(202,{stopping:true});setImmediate(()=>runtime.stop());return true;
}
// The existing authenticated loopback control channel carries only a sibling
// folder name and plan identifiers. Never accept commands or a serialized plan.
async function serveUpdate(request,response,runtime){
  runtime.updating=true;
  response.writeHead(200,{'Content-Type':'application/x-ndjson','Cache-Control':'no-store'});
  const send=value=>{if(!response.destroyed)response.write(JSON.stringify(value)+'\n');};
  const heartbeat=setInterval(()=>send({}),15000);
  try{
    let body='';
    request.setEncoding('utf8');
    for await(const chunk of request)body+=chunk;
    await runtime.update(JSON.parse(body),message=>send({message}));
    send({updated:true});
  }catch(error){send({error:error.message});}
  finally{clearInterval(heartbeat);runtime.updating=false;response.end();}
}
export async function requestPortalUpdate(root,running,folder,configId){
  const record=JSON.parse(await readFile(recordPath(root,running.port,running.instanceId),'utf8'));
  if(record.instanceId!==running.instanceId||record.pid!==running.pid||record.configId!==running.configId||
     record.workspaceId!==await workspaceId(root)||!/^[a-f0-9]{64}$/.test(record.token))throw new Error('门户实例记录不匹配，未切换应用。');
  const response=await fetch('http://127.0.0.1:'+running.port+UPDATE_PATH,{
    method:'POST',redirect:'error',headers:{'X-PlanHub-Control':record.token},
    body:JSON.stringify({folder,from:running.configId,to:configId})
  });
  if(!response.ok){await response.body?.cancel();throw new Error('当前门户未接受应用更新请求（HTTP '+response.status+'）。');}
  let pending='',updated=false;
  for await(const part of response.body.pipeThrough(new TextDecoderStream())){
    const lines=(pending+part).split('\n');pending=lines.pop();
    for(const line of lines){
      const result=JSON.parse(line);
      if(result.error)throw new Error(result.error);
      if(result.message)console.log(result.message);
      if(result.updated)updated=true;
    }
  }
  if(!updated)throw new Error('未收到应用更新确认，请核对试运行日志和版本回执。');
}
function portalPortClosed(port){
  return new Promise(resolve=>{
    const socket=net.createConnection({host:'127.0.0.1',port});
    const finish=closed=>{socket.destroy();resolve(closed);};
    socket.once('connect',()=>finish(false));
    socket.once('error',error=>finish(error.code==='ECONNREFUSED'));
    socket.setTimeout(500,()=>finish(false));
  });
}
export async function stopPortal(root,port,report){
  const running=await probePortal(port);
  if(!running)throw new Error('未找到可识别的门户；不会结束占用端口的其他程序。');
  if(running.workspaceId!==await workspaceId(root))throw new Error('端口属于其他工作区，不会停止。');
  let record;
  const filename=recordPath(root,port,running.instanceId);
  try{
    let raw;
    try{raw=await readFile(filename,'utf8');}catch(error){
      if(error.code!=='ENOENT')throw error;
      raw=await readFile(path.join(root,'artifacts','portal-instances',path.basename(filename)),'utf8');
    }
    record=JSON.parse(raw);
  }catch{throw new Error('缺少当前门户的本机实例记录；不会按端口强制结束程序。');}
  if(record.instanceId!==running.instanceId||record.pid!==running.pid||typeof record.token!=='string')throw new Error('门户实例记录不匹配；不会停止。');
  const response=await fetch('http://127.0.0.1:'+port+STOP_PATH,{method:'POST',redirect:'error',headers:{'X-PlanHub-Control':record.token},signal:AbortSignal.timeout(3000)});
  await response.arrayBuffer();if(response.status!==202)throw new Error('门户未接受停止请求。');
  report?.('旧门户已接受停止请求（HTTP 202，PID '+running.pid+'），正在等待监听端口 '+port+' 释放。');
  // The listener closes before in-flight saves finish. A cooperative dev
  // instance removes its own record only after backend cleanup.
  if(running.waitForShutdown){
    const deadline=Date.now()+60000;
    do {
      try {
        const contents=await readFile(filename,'utf8');
        const state=JSON.parse(contents);
        if(state.instanceId===running.instanceId&&state.shutdownIssue){
          await unregisterPortal(root,{identity:running});
          const {interrupted,backendsPending}=state.shutdownIssue;
          throw new Error('门户监听已停止。'+(interrupted?'有请求超时中断，重试前请核对保存结果。':'')+
            (backendsPending?'仍有后端退出状态未确认，请核对服务日志。':''));
        }
      }
      catch(error) {
        if(error instanceof SyntaxError){await new Promise(resolve=>setTimeout(resolve,100));continue;}
        if(error.code!=='ENOENT')throw error;
        report?.('旧门户已完成请求排空和后端清理。');
        return;
      }
      await new Promise(resolve=>setTimeout(resolve,100));
    }while(Date.now()<deadline);
    throw new Error('门户仍在排空请求或回收服务，请核对启动日志。');
  }
  for(let attempt=0;attempt<50;attempt++){
    const current=await probePortal(port);
    if(current&&current.instanceId!==running.instanceId){
      report?.('端口 '+port+' 已响应其他门户实例，旧实例不再通过此端口提供服务。');
      return;
    }
    // A slow shutdown can block health responses while its listener is still open.
    if(!current&&await portalPortClosed(port)){
      report?.('旧门户监听端口 '+port+' 已关闭。');
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw new Error('门户仍在停止中，请稍后重试。');
}
