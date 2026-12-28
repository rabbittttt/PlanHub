// Windows-only preview of immutable release payloads. No source checkout is used.
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import {execFile} from 'node:child_process';
import {access,lstat,open,readdir,readFile,writeFile,mkdir,rename,unlink} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs,promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {validateDelivery,validateReleases,validateBindings,hashFile,DELIVERY_SCHEMA,DELIVERY_PLATFORM} from './delivery-validation.mjs';
import {readRelease,validatePythonEntry} from './release-validation.mjs';
import {checkSnapshotCompatibility} from './preview-compatibility.mjs';
import {releaseSopGateway,containerSpec,checkService,createContainerPortal,loadPortalAccess,validateRuntime,readJson} from './container-runtime.mjs';
import {startLocalPreviewPortal,LOCAL_PREVIEW_PORT,LOCAL_PREVIEW_ORIGIN} from './local-preview-gateway.mjs';
import {createServer} from './dev-server.mjs';
import {spawnService,stopService} from './service-process.mjs';
import {createPortalInstance,registerPortal,unregisterPortal,probePortal,requestPortalUpdate,stopPortal,workspaceId} from './portal-instance.mjs';
import {probeWindowsRuntime,resolveWindowsRuntime} from './windows-runtime.mjs';
import {previewEndpoint,launchWindowsEntry,windowsAuth} from './windows-entry.mjs';
import {previewUpdates} from './preview-update.mjs';

const SELF=fileURLToPath(import.meta.url);
const PORT=LOCAL_PREVIEW_PORT;
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
const inside=(base,target)=>{const value=path.relative(base,target);return !value||(!value.startsWith('..'+path.sep)&&value!=='..'&&!path.isAbsolute(value));};
export async function noPreviewLinks(filename){
  let current=path.resolve(filename);
  for(;;){
    try{if((await lstat(current)).isSymbolicLink())throw new Error('Linked preview paths are not allowed: '+current);}catch(error){if(error.code!=='ENOENT')throw error;}
    const parent=path.dirname(current);if(parent===current)return;current=parent;
  }
}
export async function freePreviewPort(port){
  return new Promise((resolve,reject)=>{
    const listener=net.createServer();
    listener.once('error',error=>reject(new Error('Port '+port+' is unavailable ('+error.code+'). No other program will be stopped.')));
    listener.listen(port,'127.0.0.1',()=>listener.close(resolve));
  });
}
async function noTreeLinks(root){
  // The root and its ancestors have been checked. Dirents describe the entry
  // itself, so we need not stat the entire chain of parents for every file.
  const pending=[root],started=Date.now();
  let directories=0,files=0;
  const progress=()=>console.log('运行目录已检查 '+directories+' 个目录、'+files+' 个文件，耗时 '+((Date.now()-started)/1000).toFixed(1)+' 秒。');
  const timer=setInterval(progress,10000);
  try{
    while(pending.length){
      const directory=pending.pop();
      if(!(await lstat(directory)).isDirectory())throw new Error('Linked preview paths are not allowed: '+directory);
      for(const entry of await readdir(directory,{withFileTypes:true})){
        if(entry.isFile())files++;
        else if(entry.isDirectory())pending.push(path.join(directory,entry.name));
        else throw new Error('Linked preview paths and non-file entries are not allowed: '+path.join(directory,entry.name));
      }
      directories++;
    }
    progress();
  }finally{clearInterval(timer);}
}
function previewConfigId({packageRoot,manifest,releaseSources,config,runtimeDirectory,runtimeFingerprint}){
  return digest(JSON.stringify({packageRoot,delivery:manifest,releaseSources,config,runtimeDirectory,runtimeFingerprint}));
}
// Only child payloads may change while the gateway stays alive.
function workerSignature({manifest,config,runtimeDirectory,runtimeFingerprint}){
  const launcher=Object.entries(manifest.files).filter(([name])=>name.startsWith('launcher/')).sort();
  return digest(JSON.stringify([launcher,manifest.contractHash,config,runtimeDirectory,runtimeFingerprint]));
}
// Only the last successful preview identifies which immutable releases to reuse.
// Keep a flat map so retrying a failed switch never follows a chain of patches.
async function resolvePreviewApplications(delivery,runtimeRoot){
  const {root,manifest,bindings}=delivery;
  const releaseSources=Object.fromEntries(manifest.applications.map(id=>[id,{
    directory:root,sha256:manifest.files['releases/'+id+'/app-release.json']
  }]));
  if(!manifest.selective){
    if(!manifest.complete)throw new Error('Use a complete current delivery folder for local preview.');
    return {...delivery,releaseSources,versions:manifest.versions};
  }
  const parent=path.dirname(root);
  if(runtimeRoot!==path.join(parent,'planhub-runtime'))throw new Error('按应用更新仅支持直接试运行，隔离副本请用 0 或 1 整包。');
  const receipt=await readOptionalJson(path.join(runtimeRoot,'native-direct.json'));
  const confirmed=receipt?.confirmedAt?receipt:receipt?.lastConfirmed;
  if(confirmed?.schemaVersion!==1||!confirmed.confirmedAt||!confirmed.versions||!confirmed.packageDirectory){
    throw new Error('没有上次成功试运行的版本记录。请先用 0 或 1 整包成功运行 preview.cmd。');
  }
  const ids=Object.keys(bindings);
  if(Object.keys(confirmed.versions).sort().join('|')!==[...ids].sort().join('|'))throw new Error('已启用应用有增减，请用 0 或 1 整包更新。');
  const previous=new Map();
  const legacy=confirmed.releaseSources===undefined;
  async function previousManifest(directory){
    if(previous.has(directory))return previous.get(directory);
    if(typeof directory!=='string'||path.resolve(directory)!==directory||path.dirname(directory)!==parent||
       !/^planhub-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(path.basename(directory))||/^planhub-(runtime|preview)$/i.test(path.basename(directory))){
      throw new Error('应用来源必须是同层发布包，请用 0 或 1 整包更新。');
    }
    const old=await readOptionalJson(path.join(directory,'delivery.json'));
    if(!old||old.schemaVersion!==DELIVERY_SCHEMA||old.platform!==DELIVERY_PLATFORM||
       !(old.complete===true||(!legacy&&old.selective===true))||old.contractHash!==manifest.contractHash){
      throw new Error('原发布包缺失或应用启动配置已变化，请恢复原包或用 0 或 1 整包更新。原包：'+directory);
    }
    previous.set(directory,old);
    return old;
  }
  // Older full deliveries only recorded packageDirectory and versions.
  await previousManifest(confirmed.packageDirectory);
  const releases={...delivery.releases};
  for(const id of ids){
    if(Object.hasOwn(releases,id))continue;
    const source=legacy?{directory:confirmed.packageDirectory}:confirmed.releaseSources?.[id];
    const directory=source?.directory,old=await previousManifest(directory);
    const name='releases/'+id+'/app-release.json',hash=old.files?.[name];
    try{
      await noPreviewLinks(path.join(directory,name));
      if(!old.applications?.includes(id)||old.versions?.[id]!==confirmed.versions[id]||
         (!legacy&&source.sha256!==hash)||await hashFile(path.join(directory,name))!==hash)throw new Error('原应用清单或版本不一致');
      releases[id]=await readRelease(path.join(directory,'releases',id),id,{checkPayload(relative,sha256){
        if(old.files['releases/'+id+'/payload/'+relative]!==sha256)throw new Error('原发布包文件校验失败：'+relative);
      }});
      if(releases[id].manifest.version!==confirmed.versions[id])throw new Error('原应用版本不一致');
      releaseSources[id]={directory,sha256:hash};
    }catch(error){throw new Error('无法复用 '+id+'（'+directory+'）：'+error.message+'。请恢复原包或用 0 或 1 整包更新。');}
  }
  await validateReleases(releases,{complete:true});
  validateBindings(bindings,releases);
  console.log('本次更新：'+manifest.applications.join(', ')+'。其余应用沿用上次试运行成功的版本。');
  return {...delivery,releases,releaseSources,versions:{...confirmed.versions,...manifest.versions}};
}
export async function loadNativePlan(packageRoot,runtimeRoot,{directConfig,probe}={}){
  packageRoot=path.resolve(packageRoot);runtimeRoot=path.resolve(runtimeRoot);
  await noPreviewLinks(runtimeRoot);
  const previewRoot=path.join(path.dirname(packageRoot),'planhub-preview');
  const direct=runtimeRoot===path.join(path.dirname(packageRoot),'planhub-runtime');
  if(!direct&&(path.dirname(runtimeRoot)!==previewRoot||!/^snapshot-[a-f0-9]{32}$/.test(path.basename(runtimeRoot))))throw new Error('Use the snapshot created by preview.cmd or its sibling planhub-runtime.');
  if(inside(packageRoot,runtimeRoot)||inside(runtimeRoot,packageRoot))throw new Error('Preview data must be outside the program package.');
  console.log('正在核对交付清单和文件校验值：'+packageRoot);
  const delivery=await resolvePreviewApplications(await validateDelivery(packageRoot,{requireComplete:!direct}),runtimeRoot);
  console.log(delivery.manifest.runtimeMode==='reuse'?'正在核对同层完整包及其环境是否满足新版应用依赖。':'正在核对包内 Windows 运行环境。');
  const windowsRuntime=await resolveWindowsRuntime(delivery,{probe});
  console.log('本次选用的 Windows 运行环境：'+windowsRuntime.directory);
  console.log('发布包校验通过。正在核对运行目录和配置：'+runtimeRoot);
  await noTreeLinks(runtimeRoot);
  let gatewayOrigin;
  const configFile=path.join(runtimeRoot,direct?'native-preview.json':'config.json');await noPreviewLinks(configFile);
  const config=validateRuntime(directConfig??await readJson(configFile));
  loadPortalAccess(delivery.releases.planhub.payload,delivery.bindings,config,runtimeRoot);
  if(!config.preview)throw new Error('Use preview.cmd to prepare the local runtime identity.');
  if(direct){
    if(config.preview.mode!=='direct'||path.resolve(config.preview.sourceDirectory)!==runtimeRoot)throw new Error('Invalid direct runtime identity.');
    const sourceFile=path.join(runtimeRoot,'config.json'),source=await readJson(sourceFile);
    if(source.publicOrigin && source.publicOrigin!==LOCAL_PREVIEW_ORIGIN && !source.publicOrigin.endsWith('.invalid')){
      gatewayOrigin=source.publicOrigin;
      validateRuntime({...config,previewGatewayOrigin:gatewayOrigin});
    }
    const endpoint=previewEndpoint(source,PORT);
    if(source.windowsPreviewDomain!==undefined){
      if(process.platform!=='win32'||!gatewayOrigin)throw new Error('Windows preview requires an external workbench origin on Windows.');
      if(source.himaPostMessage===true){
        const shell=await readFile(path.join(delivery.releases.planhub.payload,'index.html'),'utf8');
        if(!shell.includes('<!--planhub-hima-->'))throw new Error('此门户版本不支持 HIMA 内嵌工号。请在 A 更新工作台，选择 1 打包全部程序。');
      }
      for(const file of ['windows-entry.ps1','windows-entry.cs']){
        if(!delivery.manifest.files['launcher/'+file])throw new Error('Windows entry is missing from this delivery: '+file);
      }
    }
    const expected={...source,...endpoint,preview:config.preview};
    if(config.preview.sourceConfigHash!==(await hashFile(sourceFile)).toUpperCase()||JSON.stringify(Object.entries(expected).sort())!==JSON.stringify(Object.entries(config).sort()))throw new Error('Runtime configuration changed. Stop and restart preview.cmd.');
    for(const [name,field] of [['deployment-active.json','mayBeRunning'],['deployment-state.json','running']]){
      try{if((await readJson(path.join(runtimeRoot,name)))[field]!==false)throw new Error('Stop Docker services before direct local startup.');}catch(error){if(error.code!=='ENOENT')throw error;}
    }
  }else if(inside(runtimeRoot,path.resolve(config.preview.sourceDirectory))||inside(path.resolve(config.preview.sourceDirectory),runtimeRoot))throw new Error('Source data and preview snapshot must be separate.');
  const python=windowsRuntime.python;
  if(Object.values(delivery.releases).some(release=>release.manifest.type==='service'))await access(python);
  const bindings={};
  for(const id of Object.keys(delivery.releases)){
    const binding=delivery.bindings[id],release=delivery.releases[id];
    if(!binding||binding.type!==release.manifest.type)throw new Error('Release binding differs for '+id);
    bindings[id]={...binding};
  }
  const source=path.resolve(config.preview.sourceDirectory);await noPreviewLinks(source);
  const plan={...delivery,packageRoot,runtimeRoot,config,gatewayOrigin,bindings,python,node:windowsRuntime.node,runtimeDirectory:windowsRuntime.directory,runtimeFingerprint:windowsRuntime.fingerprint,port:config.port};
  return {...plan,configId:previewConfigId(plan)};
}
async function existing(plan,expectedIdentity){
  const running=await probePortal(plan.port);if(!running)return false;
  if(expectedIdentity&&(running.pid!==expectedIdentity.pid||running.instanceId!==expectedIdentity.instanceId))throw new Error('The preview instance changed during its readiness check.');
  if(running.workspaceId!==await workspaceId(plan.runtimeRoot)||running.configId!==plan.configId)throw new Error('Another package or snapshot is running. Stop it with its stop-preview.cmd first.');
  const record=await readPortRecord(plan,running);
  if(plan.config.preview.mode==='direct'&&plan.config.windowsPreviewDomain!==undefined&&
      (!record.windowsEntryPid||!pidIsAlive(record.windowsEntryPid)))throw new Error('Windows 认证入口未运行，请停止旧服务并重新启动。');
  for(const [id,binding] of Object.entries(plan.bindings))if(id!=='planhub'){
    if(!await verifyNativeListener({pid:record.processes[id]},record.ports[id]))throw new Error('A preview backend is no longer listening. Stop this preview before restarting.');
    await checkService(id,{...binding,port:record.ports[id]},plan.config);
  }
  return true;
}
async function readPortRecord({runtimeRoot,bindings},running){
  const filename=path.join(runtimeRoot,'native-ports.json');await noPreviewLinks(filename);
  const ownerFile=path.join(runtimeRoot,'native-owner.json');await noPreviewLinks(ownerFile);
  const owner=await readJson(ownerFile),record=await readJson(filename);
  const ids=Object.keys(bindings??record.ports??{}).filter(id=>id!=='planhub').sort(),ports=new Set([running.port]);
  if(record.schemaVersion!==1||record.pid!==running.pid||record.instanceId!==running.instanceId||record.configId!==running.configId||owner.pid!==running.pid||typeof owner.lease!=='string'||owner.lease!==record.lease||!record.ports||Array.isArray(record.ports)||Object.keys(record.ports).sort().join('|')!==ids.join('|')||!record.processes||Array.isArray(record.processes)||Object.keys(record.processes).sort().join('|')!==ids.join('|'))throw new Error('Running preview port record does not match its owned process. Stop this preview before restarting.');
  for(const id of ids){
    const port=record.ports[id],pid=record.processes[id];
    const offline=pid===null&&running.updateProtocol===1;
    if(!Number.isInteger(port)||port<1024||port>65535||ports.has(port)||(!offline&&(!Number.isInteger(pid)||pid<=0||(bindings?.[id].type==='static'&&pid!==running.pid))))throw new Error('Invalid running preview port mapping. Stop this preview before restarting.');ports.add(port);
  }
  return record;
}
async function clearPortRecord(plan,lease){
  const filename=path.join(plan.runtimeRoot,'native-ports.json');
  try{await noPreviewLinks(filename);const current=await readJson(filename);if(current.pid===process.pid&&current.configId===plan.configId&&current.lease===lease)await unlink(filename);}catch(error){if(error.code!=='ENOENT')console.error('Check preview port record: '+filename);}
}
async function reserveBackendPort(preferred){
  async function reserve(port){
    const listener=net.createServer(socket=>socket.destroy());
    await listen(listener,port);
    return {port:listener.address().port,release:()=>new Promise((resolve,reject)=>{if(!listener.listening){resolve();return;}listener.close(error=>error?reject(error):resolve());})};
  }
  try{return await reserve(preferred);}catch(error){if(!['EADDRINUSE','EACCES'].includes(error.code))throw error;return reserve(0);}
}
async function allocateBackendBindings(plan){
  const bindings={planhub:plan.bindings.planhub},reservations=new Map();
  try{
    for(const [id,binding] of Object.entries(plan.bindings)){
      if(id==='planhub')continue;
      const reservation=await reserveBackendPort(binding.port);reservations.set(id,reservation);
      bindings[id]={...binding,port:reservation.port};
    }
    return {bindings,reservations};
  }catch(error){await Promise.allSettled([...reservations.values()].map(reservation=>reservation.release()));throw error;}
}
const runFile=promisify(execFile);
async function verifyNativeListener(child,port){
  if(process.platform!=='win32')return true;
  const fail=message=>{const error=new Error(message);error.code='PREVIEW_PORT_OWNERSHIP';return error;};
  const executable=path.join(process.env.SystemRoot,'System32','netstat.exe');
  const result=await runFile(executable,['-ano','-p','tcp'],{windowsHide:true,encoding:'utf8',timeout:10000,maxBuffer:4*1024*1024})
    .catch(()=>{throw fail('Could not verify the owned backend listener on port '+port+'. No existing program will be reused.');});
  const listener=new RegExp('^\\s*TCP\\s+127\\.0\\.0\\.1:'+port+'\\s+0\\.0\\.0\\.0:0\\s+LISTEN(?:ING)?\\s+(\\d+)\\s*$','i');
  const owners=result.stdout.split(/\r?\n/).map(line=>line.match(listener)).filter(Boolean).map(match=>Number(match[1]));
  if(!owners.length)return false;
  if(!Number.isInteger(child.pid)||owners.length!==1||owners[0]!==child.pid)throw fail('Backend port '+port+' does not belong to the process started by this preview. Retry preview.cmd; no other program will be stopped.');
  return true;
}
async function claimRuntime(runtimeRoot){
  const filename=path.join(runtimeRoot,'native-owner.json');await noPreviewLinks(filename);
  try{
    const previous=await readJson(filename);
    if(!Number.isInteger(previous.pid)||previous.pid<=0||typeof previous.lease!=='string')throw new Error('Invalid native preview owner record: '+filename);
    let alive=true;try{process.kill(previous.pid,0);}catch(error){if(error.code==='ESRCH')alive=false;else throw error;}
    if(alive)throw new Error('This snapshot is still owned by a running preview. Stop it first.');
    await unlink(filename);
  }catch(error){if(error.code!=='ENOENT')throw error;}
  const lease=crypto.randomUUID();await writeFile(filename,JSON.stringify({pid:process.pid,lease}),{flag:'wx'});
  const unlock=async()=>{try{if((await readJson(filename)).lease===lease)await unlink(filename);}catch(error){if(error.code!=='ENOENT')console.error('Check preview owner record: '+filename);}};
  unlock.lease=lease;return unlock;
}
function listen(server,port){return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});}
export function portablePythonArguments(args,release){
  validatePythonEntry(args,release.manifest,release.payload);
  // The bundled interpreter uses an isolated ._pth file. Explicitly add only
  // this verified release's script directory, without inheriting A's paths.
  const bootstrap='import runpy,sys,pathlib;script=sys.argv[1];sys.argv=sys.argv[1:];sys.path.insert(0,str(pathlib.Path(script).resolve().parent));runpy.run_path(script,run_name="__main__")';
  return ['-B','-c',bootstrap,...args.slice(1)];
}
// Check the exact resolved file, including legacy shared roots, without creating a DB.
export async function checkRulesDatabase(filename){
  await noPreviewLinks(filename);
  try{
    if(!(await lstat(filename)).isFile())throw new Error('Expected a regular file');
    const handle=await open(filename,'r');
    try{
      const header=Buffer.alloc(16);
      const {bytesRead}=await handle.read(header,0,header.length,0);
      if(bytesRead!==header.length||header.toString('latin1')!=='SQLite format 3\0')throw new Error('Invalid SQLite header');
    }finally{await handle.close();}
  }catch(error){
    throw new Error('SOP 车型规则库不可用，请核对文件及读取权限：'+filename+' ('+(error.code??error.message)+')',{cause:error});
  }
}
async function prepareLiveUpdate(plan,identity,request){
  const {folder,from,to}=request;
  if(typeof folder!=='string'||!/^planhub-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(folder)||/^planhub-(runtime|preview)$/i.test(folder)||
     from!==plan.configId||from!==identity.configId||!/^[a-f0-9]{64}$/.test(to))throw new Error('当前实例或更新目录不匹配。');
  const packageRoot=path.join(path.dirname(plan.runtimeRoot),folder);
  const candidate=await validateDelivery(packageRoot);
  if(!candidate.manifest.selective||candidate.manifest.applications.includes('planhub')||
     workerSignature({...plan,manifest:candidate.manifest})!==workerSignature(plan))throw new Error('本次交付需要整体切换。');
  const confirmed=await readOptionalJson(path.join(plan.runtimeRoot,'native-direct.json'));
  if(confirmed?.configId!==from||confirmed.instanceId!==identity.instanceId||!confirmed.confirmedAt)throw new Error('上次成功回执与当前实例不一致。');
  const merged=await resolvePreviewApplications(candidate,plan.runtimeRoot);
  const next={...plan,...merged,packageRoot};
  next.configId=previewConfigId(next);
  if(next.configId!==to)throw new Error('预检后版本、配置或环境发生变化，未更新。');
  for(const id of Object.keys(plan.releases)){
    const old=plan.releaseSources[id];
    if(!Object.hasOwn(candidate.releases,id)){
      const retained=next.releaseSources[id];
      if(retained?.sha256!==old.sha256||retained.directory!==old.directory)throw new Error(id+' 当前版本与回执不一致。');
      continue;
    }
    // Verify the old payload as well, before committing to a recoverable switch.
    const root=plan.releases[id].root,filename=path.join(root,'app-release.json');
    await noPreviewLinks(filename);
    if(await hashFile(filename)!==old.sha256)throw new Error(id+' 原版本清单有变，无法保证恢复。');
    await readRelease(root,id);
  }
  const source=path.join(plan.runtimeRoot,'config.json');
  await noPreviewLinks(source);
  if((await hashFile(source)).toUpperCase()!==plan.config.preview.sourceConfigHash)throw new Error('试运行配置已变化，请重新预检。');
  await readPortRecord(plan,identity);
  return {current:plan,next};
}
function previewReceipt(plan,identity){
  return {schemaVersion:1,mayBeRunning:true,packageDirectory:plan.packageRoot,versions:plan.versions,releaseSources:plan.releaseSources,
    configId:identity.configId,instanceId:identity.instanceId,confirmedAt:new Date().toISOString()};
}
export async function runNativePreview(plan,{startService=spawnService,serviceTimeoutMs=90000,drainMs,settleMs}={}){
  if(await existing(plan))return null;
  const unlock=await claimRuntime(plan.runtimeRoot);
  const children=new Map(),staticServers=new Map();
  let server,stopping=false,allocation,updates,windowsEntry;
  const cleanup=()=>{
    if(windowsEntry)stopService(windowsEntry);
    for(const child of children.values())stopService(child);
    for(const listener of staticServers.values()){listener.close();listener.closeAllConnections?.();}
  };
  const releaseOwnership=async()=>{
    for(let attempt=0;attempt<100;attempt++){
      if([windowsEntry,...children.values()].every(child=>!child?.pid||child.exitCode!==null||child.signalCode!==null||!pidIsAlive(child.pid))){
        await clearPortRecord(plan,unlock.lease);await unlock();return;
      }
      await delay(100);
    }
    console.error('后台进程仍在退出，保留试运行记录。请稍后再次运行 stop-preview.cmd。');
  };
  let runtime,finalizing;
  const finalize=()=>finalizing??=(async()=>{
    stopping=true;cleanup();
    process.removeListener('exit',cleanup);process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);
    try{if(runtime)await unregisterPortal(plan.runtimeRoot,runtime);}finally{await releaseOwnership();}
  })();
  const stop=()=>{if(stopping)return;stopping=true;cleanup();server?.close();server?.closeAllConnections?.();};
  process.once('exit',cleanup);
  try{
    runtime=await createPortalInstance(plan.runtimeRoot,plan.port,plan.configId);
    // Let the authenticated inner response pass through the loopback bridge
    // before closing either side of the accepted control request.
    runtime.stop=()=>setTimeout(()=>{
      if(stopping||runtime.updating)return;
      stopping=true;
      // Stop accepting new requests. Let in-flight saves and downloads finish
      // before the 'close' handler stops the business services.
      server.drainPreview();
    },100);
    await freePreviewPort(plan.port);
    allocation=await allocateBackendBindings(plan);
    const ports=Object.fromEntries(Object.entries(allocation.bindings).filter(([id])=>id!=='planhub').map(([id,binding])=>[id,binding.port]));
    const portFile=path.join(plan.runtimeRoot,'native-ports.json');await noPreviewLinks(portFile);
    const portRecord={schemaVersion:1,workerSignature:workerSignature(plan),pid:process.pid,instanceId:runtime.identity.instanceId,lease:unlock.lease,configId:plan.configId,ports,processes:{}};
    await saveRuntimeJson(portFile,portRecord);
    const assertRunning=id=>{
      const binding=allocation.bindings[id],child=children.get(id);
      if(binding.type==='service'&&(!child||child.exitCode!==null||child.signalCode!==null))throw new Error(id+' 子进程已退出。');
      if(binding.type==='static'&&!staticServers.get(id)?.listening)throw new Error(id+' 静态服务已退出。');
    };
    const check=async id=>{
      assertRunning(id);
      const binding=allocation.bindings[id];
      if(!await verifyNativeListener({pid:portRecord.processes[id]},binding.port))throw new Error(id+' 未监听预期端口。');
      assertRunning(id);
      await checkService(id,binding,plan.config);
      assertRunning(id);
    };
    async function startBackend(id,release,reservation){
      const binding=allocation.bindings[id];
      binding.port=reservation.port;
      ports[id]=binding.port;
      console.log('正在启动 '+id+'，本机端口 '+binding.port+'。');
      if(binding.type==='static'){
        const listener=createServer({root:plan.runtimeRoot,portalRoot:release.payload,applications:{}});
        staticServers.set(id,listener);
        await reservation.release();
        await listen(listener,binding.port);
        portRecord.processes[id]=process.pid;
        await saveRuntimeJson(portFile,portRecord);
        return;
      }
      const spec=containerSpec(id,binding,plan.config,{runtime:plan.runtimeRoot,payload:release.payload,python:plan.python,pathApi:path,vehicleBinding:plan.bindings['vehicle-config']});
      spec.env.PLANHUB_PYTHON_APP_ROOT=release.payload;
      delete spec.env.VIRTUAL_ENV;
      const nodeDirectory=path.join(plan.runtimeDirectory,'node');
      spec.env.PATH=[nodeDirectory,path.dirname(plan.python),spec.env.PATH??spec.env.Path??''].join(path.delimiter);
      delete spec.env.Path;
      if(id==='sop')spec.env.SOP_NODE_PATH=path.join(nodeDirectory,'node.exe');
      await mkdir(spec.data,{recursive:true});await noPreviewLinks(spec.data);
      if(id==='sop'){
        await checkRulesDatabase(spec.vehicleRulesDb);
        const gatewayFile=path.join(plan.runtimeRoot,'config/sop-local.json');await noPreviewLinks(gatewayFile);await mkdir(path.dirname(gatewayFile),{recursive:true});
        await writeFile(gatewayFile,JSON.stringify(releaseSopGateway(spec,plan.config.publicOrigin)));
      }
      const logDirectory=path.join(plan.runtimeRoot,'logs',id);
      await reservation.release();
      if(stopping)throw new Error('门户正在停止。');
      const child=startService(plan.python,portablePythonArguments(spec.args,release),{cwd:release.payload,env:spec.env,logDirectory});
      children.set(id,child);
      portRecord.processes[id]=child.pid??null;
      let failed=false;
      child.once('error',()=>{failed=true;});
      child.once('exit',()=>{
        failed=true;
        if(server?.listening&&!stopping&&children.get(id)===child){
          if(updates){
            updates.offline.add(id);
            if(!updates.paused.has(id))console.error(id+' 子进程已退出，已暂停该入口，其他应用继续运行。');
            return;
          }
          console.error(id+' exited. Stopping this preview process set.');stop();
        }
      });
      await saveRuntimeJson(portFile,portRecord);
      const started=Date.now();let ready=false;
      while(!failed&&!stopping&&Date.now()-started<serviceTimeoutMs){
        try{
          // Ownership is checked before health: SOP health includes a proxy key.
          if(await verifyNativeListener(child,binding.port)&&!failed){await checkService(id,binding,plan.config);ready=true;break;}
        }catch(error){if(error.code==='PREVIEW_PORT_OWNERSHIP')throw error;}
        await delay(250);
      }
      if(!ready||failed)throw new Error(id+' did not start. See '+logDirectory);
      console.log(id+' ready (loopback port '+binding.port+', PID '+child.pid+', '+(Date.now()-started)+' ms).');
    }
    for(const [id,reservation] of allocation.reservations)await startBackend(id,plan.releases[id],reservation);
    async function replace(id,release){
      const child=children.get(id),listener=staticServers.get(id);
      if(child){
        if(!await stopService(child,{nonBlocking:true}))throw new Error(id+' 旧服务尚未退出，未启动第二个进程。');
        children.delete(id);
      }
      if(listener){
        if(listener.listening)await new Promise(resolve=>{listener.close(resolve);listener.closeAllConnections?.();});
        staticServers.delete(id);
      }
      portRecord.processes[id]=null;
      await saveRuntimeJson(portFile,portRecord);
      const reservation=await reserveBackendPort(plan.bindings[id].port);
      try{await startBackend(id,release,reservation);}
      finally{await reservation.release();}
    }
    if(plan.config.preview.mode==='direct'){
      updates=previewUpdates({
        prepare:request=>prepareLiveUpdate(plan,runtime.identity,request),
        replace,check,stopping:()=>stopping,drainMs,settleMs,
        async commit(next,switchSeconds){
          next.manifest.applications.forEach(assertRunning);
          const identity={...runtime.identity,configId:next.configId};
          const receipt={...previewReceipt(next,identity),switchSeconds,updatedApplications:next.manifest.applications};
          try{
            portRecord.configId=next.configId;
            await saveRuntimeJson(portFile,portRecord);
            await registerPortal(plan.runtimeRoot,{...runtime,identity});
            next.manifest.applications.forEach(assertRunning);
            await saveRuntimeJson(path.join(plan.runtimeRoot,'native-direct.json'),receipt);
          }catch(error){
            portRecord.configId=plan.configId;
            await registerPortal(plan.runtimeRoot,runtime);
            throw error;
          }
          runtime.identity=identity;
          plan=next;
        }
      });
      runtime.identity.updateProtocol=1;
      runtime.acceptRequest=(id,response)=>{
        const child=children.get(id);
        if(child&&(child.exitCode!==null||child.signalCode!==null))return false;
        return updates.acceptRequest(id,response);
      };
      runtime.update=updates.update;
    }
    await saveRuntimeJson(portFile,portRecord);
    const portal=createContainerPortal(plan.releases.planhub.payload,allocation.bindings,plan.config,{root:plan.runtimeRoot,runtime});
    await registerPortal(plan.runtimeRoot,runtime);
    let authenticate;
    if(plan.config.preview.mode==='direct'&&plan.config.windowsPreviewDomain!==undefined){
      windowsEntry=await launchWindowsEntry(plan,()=>{
        if(!stopping){
          console.error('Windows 身份核验进程已退出，请检查启动日志后重新运行 preview.cmd。');
          runtime.stop();
        }
      });
      portRecord.windowsEntryPid=windowsEntry.pid;
      authenticate=windowsAuth(windowsEntry,plan.gatewayOrigin);
    }
    server=await startLocalPreviewPortal(portal,{...plan.config,previewGatewayOrigin:plan.gatewayOrigin},
      {port:plan.port,host:'127.0.0.1',allowControl:true,authenticate});
    server.runtime=runtime;
    if(server.debugPort){
      portRecord.debugPort=server.debugPort;
      await saveRuntimeJson(portFile,portRecord);
    }
    // The management listener can still be finishing a save after the public listener closes.
    portal.once('close',finalize);
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
    if([...children.values()].some(child=>child.exitCode!==null||child.signalCode!==null)||!await existing(plan,runtime.identity)){
      throw new Error('A preview service exited during startup. See '+path.join(plan.runtimeRoot,'logs'));
    }
    return server;
  }catch(error){stop();if(allocation)await Promise.allSettled([...allocation.reservations.values()].map(reservation=>reservation.release()));await finalize();throw error;}
}
export async function startNativePreview(packageRoot,runtimeRoot,{settleMs=3000,timeoutMs=600000}={}){
  const plan=await loadNativePlan(packageRoot,runtimeRoot);
  if(await existing(plan)){console.log('Local preview is already running.');return {reused:true,port:plan.port};}
  return launchPreparedPreview(plan,{settleMs,timeoutMs});
}
async function launchPreparedPreview(plan,{settleMs=3000,timeoutMs=600000}={}){
  await freePreviewPort(plan.port);
  const logDirectory=path.join(plan.runtimeRoot,'logs','launcher');
  console.log('正在启动新版后台。各应用的启动进度和错误见：'+logDirectory);
  await noPreviewLinks(logDirectory);
  for(const name of ['stdout.log','stderr.log'])await noPreviewLinks(path.join(logDirectory,name));
  const child=spawnService(plan.manifest.runtimeMode==='reuse'?plan.node:process.execPath,
    [SELF,'worker','--prepared','--package',plan.packageRoot,'--runtime',plan.runtimeRoot],
    {cwd:plan.packageRoot,detached:true,ipc:true,logDirectory});
  let exited=false;child.once('exit',()=>{exited=true;});
  try{
    const message=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Preview startup timed out.')),timeoutMs);
      const done=fn=>value=>{clearTimeout(timer);fn(value);};
      child.once('message',done(resolve));child.once('error',done(reject));child.once('exit',done(()=>reject(new Error('Preview worker exited before becoming ready.'))));
      // A private parent/child pipe transmits the verified plan. It is never
      // written to the delivery or exposed on a socket or command line.
      child.send({plan},error=>{if(error)done(reject)(error);});
    });
    if(message.type!=='ready'||message.configId!==plan.configId)throw new Error(message.error||'Preview worker identity mismatch.');
    const end=Date.now()+settleMs;
    let current;
    do{
      current=await probePortal(plan.port);
      if(exited||!current||current.pid!==child.pid||current.configId!==plan.configId||current.workspaceId!==await workspaceId(plan.runtimeRoot))throw new Error('Preview did not stay running after startup.');
      await delay(Math.min(100,Math.max(0,end-Date.now())));
    }while(Date.now()<end);
    if(!await existing(plan,current))throw new Error('The preview stopped during its final service health checks.');
    if(child.connected)child.disconnect();child.unref();
    if(plan.config.preview.mode!=='direct')console.log('Local preview: '+LOCAL_PREVIEW_ORIGIN+'/');
    console.log('Data and logs: '+plan.runtimeRoot);
    return {reused:false,port:plan.port};
  }catch(error){
    const stopped=stopService(child);
    if(child.connected)child.disconnect();
    await stopped;
    child.unref();
    throw new Error(error.message+' See launcher logs: '+logDirectory);
  }
}
async function readOptionalJson(filename){
  await noPreviewLinks(filename);
  try{return await readJson(filename);}catch(error){if(error.code!=='ENOENT')throw error;return null;}
}
async function saveRuntimeJson(filename,value){
  await noPreviewLinks(filename);
  const temporary=filename+'.'+crypto.randomUUID()+'.tmp';
  await writeFile(temporary,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600});
  try{await rename(temporary,filename);}
  finally{await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
}
function pidIsAlive(pid){
  if(!Number.isInteger(pid)||pid<=0)throw new Error('Invalid preview process record.');
  try{process.kill(pid,0);return true;}catch(error){if(error.code==='ESRCH')return false;throw error;}
}
function hasLiveChildren(record){
  return (record?.windowsEntryPid!=null&&pidIsAlive(record.windowsEntryPid))||Object.values(record?.processes??{}).some(pid=>pid!==null&&pid!==record.pid&&pidIsAlive(pid));
}

// preview.ps1 holds deployment.lock throughout this operation. Keep the old
// settings and listener in place until the candidate and its inputs pass.
export async function switchNativePreview(packageRoot,runtimeRoot,user,launchOptions){
  packageRoot=path.resolve(packageRoot);runtimeRoot=path.resolve(runtimeRoot);
  if(runtimeRoot!==path.join(path.dirname(packageRoot),'planhub-runtime'))throw new Error('Direct preview requires the sibling planhub-runtime.');
  const sourceFile=path.join(runtimeRoot,'config.json'),configFile=path.join(runtimeRoot,'native-preview.json');
  const receiptFile=path.join(runtimeRoot,'native-direct.json');
  await noPreviewLinks(sourceFile);await noPreviewLinks(receiptFile);
  const source=await readJson(sourceFile);
  if(Object.hasOwn(source,'preview'))throw new Error('Use the original planhub-runtime/config.json for direct preview.');
  const sourceConfigHash=(await hashFile(sourceFile)).toUpperCase();
  const previous=await readOptionalJson(configFile);
  const endpoint=previewEndpoint(source,PORT);
  const sameSettings=previous?.port===endpoint.port&&previous.preview?.sourceConfigHash===sourceConfigHash&&previous.preview.user===user;
  const config=sameSettings?previous:{...source,...endpoint,
    preview:{schemaVersion:1,mode:'direct',user,sourceDirectory:runtimeRoot,sourceConfigHash,createdAt:new Date().toISOString()}};
  console.log('切换前正在校验发布包、Windows 运行环境和数据路径，当前服务可继续使用。');
  const plan=await loadNativePlan(packageRoot,runtimeRoot,{directConfig:config});
  console.log('正在核对共享输入目录及各动态应用的启动参数。');
  if(!(await lstat(path.join(runtimeRoot,config.sharedDirectory))).isDirectory())throw new Error('Prepare the shared data directory first.');
  const requirements=[];
  for(const [id,binding] of Object.entries(plan.bindings)){
    if(binding.type!=='service')continue;
    const release=plan.releases[id];
    const spec=containerSpec(id,binding,config,{runtime:runtimeRoot,payload:release.payload,python:plan.python,pathApi:path,vehicleBinding:plan.bindings['vehicle-config']});
    if(id==='sop')await checkRulesDatabase(spec.vehicleRulesDb);
    portablePythonArguments(spec.args,release);
    requirements.push(path.join(release.payload,'requirements.txt'));
  }
  if(requirements.length&&plan.manifest.runtimeMode!=='reuse'){
    console.log('正在核对 '+requirements.length+' 个动态应用的 Python 依赖。');
    await probeWindowsRuntime({directory:plan.runtimeDirectory,node:plan.node,python:plan.python},requirements);
  }
  if(sourceConfigHash!==(await hashFile(sourceFile)).toUpperCase())throw new Error('Runtime configuration changed during validation. Run preview.cmd again.');
  // Older direct Windows packages used a separate loopback control port.
  // Use only the confirmed workspace identity and its existing stop token.
  const legacy=previous?.preview?.mode==='direct'&&previous.windowsPreviewDomain&&previous.port===PORT+1;
  const running=(legacy&&await probePortal(previous.port))||await probePortal(plan.port);
  const workspace=await workspaceId(runtimeRoot);
  if(running&&running.workspaceId!==workspace)throw new Error('Port belongs to a different workbench or snapshot. It was left running.');
  const previousReceipt=await readOptionalJson(receiptFile);
  const lastConfirmed=previousReceipt?.confirmedAt?previousReceipt:previousReceipt?.lastConfirmed;
  let switchedAt;
  const reused=running?.configId===plan.configId;
  if(!reused&&config.windowsPreviewDomain){
    // Compile and initialize the Windows provider before retiring the old workspace.
    const check=await launchWindowsEntry(plan,()=>{});
    check.stdin.end();
  }
  if(reused){
    console.log('已识别同配置的运行实例（PID '+running.pid+'），正在核对端口归属和各应用的健康状态。');
    if(!await existing(plan))throw new Error('Preview stopped during verification. Run preview.cmd again.');
  }else{
    if(running){
      if(!previous)throw new Error('The current preview configuration is missing. The running preview was left in place.');
      const record=await readPortRecord({runtimeRoot},running);
      if(plan.manifest.selective&&!plan.manifest.applications.includes('planhub')){
        if(running.updateProtocol===1&&sameSettings&&record.workerSignature===workerSignature(plan)){
          console.log('门户及未选应用继续运行，正在请求更新：'+plan.manifest.applications.join(', '));
          await requestPortalUpdate(runtimeRoot,running,path.basename(packageRoot),plan.configId);
          const current=await probePortal(plan.port),confirmed=await readOptionalJson(receiptFile);
          if(current?.instanceId!==running.instanceId||current.configId!==plan.configId||
             confirmed?.instanceId!==current.instanceId||confirmed.configId!==plan.configId)throw new Error('未能确认切换后的门户身份和应用版本，请核对试运行回执。');
          await readPortRecord(plan,current);
          console.log('所选应用更新完成，耗时 '+confirmed.switchSeconds+' 秒。版本回执：'+receiptFile);
          return {reused:false,port:plan.port,instanceId:current.instanceId,updatedApplications:confirmed.updatedApplications};
        }
        console.log(running.updateProtocol===1?'运行环境、配置、账号或启动程序已变化，需要整体切换。':'当前后台尚不支持按应用重启，本次需要整体切换以启用新功能。');
      }
      console.log('新发布包已通过预检，正在停止旧服务并切换版本…');
      switchedAt=Date.now();
      await stopNativePreview(runtimeRoot);
    }else{
      console.log('门户端口未返回可识别的健康响应。正在核对端口及遗留进程记录。');
      await freePreviewPort(plan.port);
      const owner=await readOptionalJson(path.join(runtimeRoot,'native-owner.json'));
      const ports=await readOptionalJson(path.join(runtimeRoot,'native-ports.json'));
      if((owner&&pidIsAlive(owner.pid))||hasLiveChildren(ports))throw new Error('A previous preview is still using the runtime. Wait for it to finish stopping.');
    }
    // Keep Docker interlocked; a candidate is not a confirmed version.
    await saveRuntimeJson(receiptFile,{schemaVersion:1,mayBeRunning:true,pendingPackage:packageRoot,lastConfirmed});
    try{
      await saveRuntimeJson(configFile,config);
      await launchPreparedPreview(plan,launchOptions);
    }catch(error){
      if(lastConfirmed?.packageDirectory)console.error('上次成功试运行的发布包：'+lastConfirmed.packageDirectory+'。请先确认当前服务状态和数据兼容性，再决定是否重新运行旧包。');
      throw error;
    }
  }
  console.log('正在核对门户运行身份及本次试运行版本。');
  const current=await probePortal(plan.port);
  if(!current||current.configId!==plan.configId||current.workspaceId!==workspace)throw new Error('The new preview identity could not be confirmed.');
  const receipt=previewReceipt(plan,current);
  if(switchedAt)receipt.switchSeconds=Number(((Date.now()-switchedAt)/1000).toFixed(1));
  if(reused){
    if(previousReceipt?.instanceId===current.instanceId&&Number.isFinite(previousReceipt.switchSeconds))receipt.switchSeconds=previousReceipt.switchSeconds;
    if(previousReceipt?.instanceId===current.instanceId&&previousReceipt.updatedApplications)receipt.updatedApplications=previousReceipt.updatedApplications;
  }
  await saveRuntimeJson(receiptFile,receipt);
  console.log((reused?'该版本已在运行，已核对服务：':'已启动并核对发布包：')+path.basename(packageRoot));
  if(switchedAt)console.log('从请求停止旧服务到确认新版本就绪共 '+receipt.switchSeconds+' 秒。');
  console.log('本次试运行版本回执：'+receiptFile);
  if(config.windowsPreviewDomain)console.log('Windows 域认证已启用，现有转发目标：'+config.publicOrigin+'，工作台网址：'+plan.gatewayOrigin+'/');
  if(config.preview.mode==='direct'&&config.himaPostMessage===true)console.log('已启用 HIMA 内嵌工号，直接使用父页面传来的工号。仅限受信内网使用。');
  return {reused,port:plan.port,instanceId:current.instanceId};
}

export async function stopNativePreview(runtimeRoot,{checkOwnerFile=access}={}){
  await noPreviewLinks(runtimeRoot);
  const direct=path.basename(runtimeRoot)==='planhub-runtime';
  const config=validateRuntime(await readJson(path.join(runtimeRoot,direct?'native-preview.json':'config.json')),{allowLegacyPreview:true});
  if(!config.preview)throw new Error('Stop requires a native local runtime identity.');
  const port=config.port,identity=await probePortal(port);
  const ports=await readOptionalJson(path.join(runtimeRoot,'native-ports.json'));
  if(!identity){
    console.log('门户端口 '+port+' 未返回可识别的健康响应，正在检查试运行记录中的进程。');
    try{const owner=await readJson(path.join(runtimeRoot,'native-owner.json'));try{process.kill(owner.pid,0);throw new Error('Preview is still starting or has not finished stopping. Retry shortly.');}catch(error){if(error.code!=='ESRCH')throw error;}}catch(error){if(error.code!=='ENOENT')throw error;}
    if(hasLiveChildren(ports))throw new Error('Preview child processes are still running. No unrelated or unverified PID will be stopped.');
    console.log('No native preview is running.');return;
  }
  console.log('已识别门户 PID '+identity.pid+'，正在核对停止授权并请求停止。');
  await stopPortal(runtimeRoot,port,console.log);
  const ownerFile=path.join(runtimeRoot,'native-owner.json');
  console.log('正在等待旧门户及其子进程退出，并核对运行记录是否已释放：'+ownerFile);
  // Allow a request accepted before shutdown to finish. A timeout leaves the
  // runtime claimed, so another worker cannot start on top of it.
  let deniedChecks=0;
  for(let attempt=0;attempt<1350;attempt++){
    try{await checkOwnerFile(ownerFile);}catch(error){
      // Windows can temporarily deny access while the exiting owner unlinks this file.
      if((error.code==='EPERM'||error.code==='EACCES')&&deniedChecks<20){
        if(deniedChecks===0)console.log('运行记录暂时无法访问，正在重新核对旧服务退出状态。');
        deniedChecks++;
        await delay(100);
        continue;
      }
      if(error.code!=='ENOENT'){
        console.error('旧门户已接受停止请求，但无法确认运行记录已释放。请核对当前 Windows 账户对该记录的访问权限，以及旧进程是否仍在退出。');
        throw error;
      }
      let exited=identity.pid===process.pid;
      if(!exited){try{process.kill(identity.pid,0);}catch(error){if(error.code==='ESRCH')exited=true;else throw error;}}
      if(exited&&!hasLiveChildren(ports)){console.log('Local preview and its child services stopped. Data retained.');return;}
    }
    await delay(100);
  }
  throw new Error('The preview is still releasing its process lease. Retry stop-preview.cmd shortly.');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  try{
    const mode=process.argv[2];
    const {values}=parseArgs({args:process.argv.slice(3),options:{package:{type:'string'},runtime:{type:'string'},user:{type:'string'},prepared:{type:'boolean'},'contract-hash':{type:'string'}},strict:true});
    if(!values.runtime)throw new Error('Use preview.cmd to select an isolated runtime snapshot.');
    const packageRoot=path.resolve(values.package??path.join(path.dirname(SELF),'..')),runtimeRoot=path.resolve(values.runtime);
    if(mode==='check-snapshot')console.log(JSON.stringify(await checkSnapshotCompatibility(packageRoot,runtimeRoot,values['contract-hash'])));
    else if(mode==='start')await startNativePreview(packageRoot,runtimeRoot);
    else if(mode==='switch')await switchNativePreview(packageRoot,runtimeRoot,values.user);
    else if(mode==='stop')await stopNativePreview(runtimeRoot);
    else if(mode==='worker'){
      let plan;
      if(values.prepared){
        if(!process.connected)throw new Error('Prepared preview workers require private launcher IPC.');
        plan=await new Promise((resolve,reject)=>{
          process.once('message',message=>resolve(message?.plan));
          process.once('disconnect',()=>reject(new Error('The preview launcher closed before startup.')));
        });
        if(plan?.packageRoot!==packageRoot||plan.runtimeRoot!==runtimeRoot)throw new Error('Prepared worker paths do not match.');
      }else{plan=await loadNativePlan(packageRoot,runtimeRoot);}
      await runNativePreview(plan);
      if(process.connected)process.send({type:'ready',configId:plan.configId});if(process.connected)process.disconnect();
    }else throw new Error('Use start or stop.');
  }catch(error){console.error(error.message);if(process.connected){process.send({type:'error',error:error.message});process.disconnect();}process.exitCode=1;}
}
