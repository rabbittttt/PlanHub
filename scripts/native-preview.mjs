// Windows-only preview of immutable release payloads. No source checkout is used.
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {access,lstat,open,readdir,writeFile,mkdir,rename,unlink} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {validateDelivery,validateReleases,validateBindings,hashFile,DELIVERY_SCHEMA,DELIVERY_PLATFORM} from './delivery-validation.mjs';
import {readRelease,validatePythonEntry} from './release-validation.mjs';
import {checkSnapshotCompatibility} from './preview-compatibility.mjs';
import {releaseSopGateway,containerSpec,checkService,createContainerPortal,loadPortalAccess,validateRuntime,readJson} from './container-runtime.mjs';
import {startLocalPreviewPortal,LOCAL_PREVIEW_PORT,LOCAL_PREVIEW_ORIGIN} from './local-preview-gateway.mjs';
import {createServer} from './dev-server.mjs';
import {spawnService,stopService} from './service-process.mjs';
import {createPortalInstance,registerPortal,unregisterPortal,probePortal,stopPortal,workspaceId} from './portal-instance.mjs';
import {probeWindowsRuntime,resolveWindowsRuntime} from './windows-runtime.mjs';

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
  await noPreviewLinks(root);
  for(const entry of await readdir(root,{withFileTypes:true})){
    const filename=path.join(root,entry.name);await noPreviewLinks(filename);
    if(entry.isDirectory())await noTreeLinks(filename);
    else if(!entry.isFile())throw new Error('Non-file snapshot entries are not allowed: '+filename);
  }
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
export async function loadNativePlan(packageRoot,runtimeRoot,{directConfig}={}){
  packageRoot=path.resolve(packageRoot);runtimeRoot=path.resolve(runtimeRoot);
  await noPreviewLinks(runtimeRoot);
  const previewRoot=path.join(path.dirname(packageRoot),'planhub-preview');
  const direct=runtimeRoot===path.join(path.dirname(packageRoot),'planhub-runtime');
  if(!direct&&(path.dirname(runtimeRoot)!==previewRoot||!/^snapshot-[a-f0-9]{32}$/.test(path.basename(runtimeRoot))))throw new Error('Use the snapshot created by preview.cmd or its sibling planhub-runtime.');
  if(inside(packageRoot,runtimeRoot)||inside(runtimeRoot,packageRoot))throw new Error('Preview data must be outside the program package.');
  console.log('正在核对交付清单和文件校验值：'+packageRoot);
  const delivery=await resolvePreviewApplications(await validateDelivery(packageRoot,{requireComplete:!direct}),runtimeRoot);
  console.log('发布包校验通过。正在核对运行目录和配置：'+runtimeRoot);
  await noTreeLinks(runtimeRoot);
  const configFile=path.join(runtimeRoot,direct?'native-preview.json':'config.json');await noPreviewLinks(configFile);
  const config=validateRuntime(directConfig??await readJson(configFile));
  loadPortalAccess(delivery.releases.planhub.payload,delivery.bindings,config,runtimeRoot);
  if(!config.preview)throw new Error('Use preview.cmd to prepare the local runtime identity.');
  if(direct){
    if(config.preview.mode!=='direct'||path.resolve(config.preview.sourceDirectory)!==runtimeRoot)throw new Error('Invalid direct runtime identity.');
    const sourceFile=path.join(runtimeRoot,'config.json'),source=await readJson(sourceFile);
    const expected={...source,publicOrigin:LOCAL_PREVIEW_ORIGIN,listenAddress:'127.0.0.1',port:PORT,preview:config.preview};
    if(config.preview.sourceConfigHash!==(await hashFile(sourceFile)).toUpperCase()||JSON.stringify(Object.entries(expected).sort())!==JSON.stringify(Object.entries(config).sort()))throw new Error('Runtime configuration changed. Stop and restart preview.cmd.');
    for(const [name,field] of [['deployment-active.json','mayBeRunning'],['deployment-state.json','running']]){
      try{if((await readJson(path.join(runtimeRoot,name)))[field]!==false)throw new Error('Stop Docker services before direct local startup.');}catch(error){if(error.code!=='ENOENT')throw error;}
    }
  }else if(inside(runtimeRoot,path.resolve(config.preview.sourceDirectory))||inside(path.resolve(config.preview.sourceDirectory),runtimeRoot))throw new Error('Source data and preview snapshot must be separate.');
  console.log(delivery.manifest.runtimeMode==='reuse'?'正在核对同层完整包及其环境是否满足新版应用依赖。':'正在核对包内 Windows 运行环境。');
  const windowsRuntime=await resolveWindowsRuntime(delivery);
  console.log('本次选用的 Windows 运行环境：'+windowsRuntime.directory);
  const python=windowsRuntime.python;
  if(Object.values(delivery.releases).some(release=>release.manifest.type==='service'))await access(python);
  const bindings={};
  for(const id of Object.keys(delivery.releases)){
    const binding=delivery.bindings[id],release=delivery.releases[id];
    if(!binding||binding.type!==release.manifest.type)throw new Error('Release binding differs for '+id);
    bindings[id]={...binding};
  }
  const source=path.resolve(config.preview.sourceDirectory);await noPreviewLinks(source);
  const configId=digest(JSON.stringify({packageRoot,delivery:delivery.manifest,releaseSources:delivery.releaseSources,config,runtimeDirectory:windowsRuntime.directory,runtimeFingerprint:windowsRuntime.fingerprint}));
  return {...delivery,packageRoot,runtimeRoot,config,configId,bindings,python,node:windowsRuntime.node,runtimeDirectory:windowsRuntime.directory,runtimeFingerprint:windowsRuntime.fingerprint,port:PORT};
}
async function existing(plan,expectedIdentity){
  const running=await probePortal(plan.port);if(!running)return false;
  if(expectedIdentity&&(running.pid!==expectedIdentity.pid||running.instanceId!==expectedIdentity.instanceId))throw new Error('The preview instance changed during its readiness check.');
  if(running.workspaceId!==await workspaceId(plan.runtimeRoot)||running.configId!==plan.configId)throw new Error('Another package or snapshot is running. Stop it with its stop-preview.cmd first.');
  const record=await readPortRecord(plan,running);
  for(const [id,binding] of Object.entries(plan.bindings))if(id!=='planhub'){
    if(!verifyNativeListener({pid:record.processes[id]},record.ports[id]))throw new Error('A preview backend is no longer listening. Stop this preview before restarting.');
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
    if(!Number.isInteger(port)||port<1024||port>65535||ports.has(port)||!Number.isInteger(pid)||pid<=0||(bindings?.[id].type==='static'&&pid!==running.pid))throw new Error('Invalid running preview port mapping. Stop this preview before restarting.');ports.add(port);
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
function verifyNativeListener(child,port){
  if(process.platform!=='win32')return true;
  const fail=message=>{const error=new Error(message);error.code='PREVIEW_PORT_OWNERSHIP';return error;};
  const executable=path.join(process.env.SystemRoot,'System32','netstat.exe');
  const result=spawnSync(executable,['-ano','-p','tcp'],{windowsHide:true,encoding:'utf8',timeout:10000,maxBuffer:4*1024*1024});
  if(result.error||result.status!==0)throw fail('Could not verify the owned backend listener on port '+port+'. No existing program will be reused.');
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
export async function runNativePreview(plan,{startService=spawnService,serviceTimeoutMs=90000}={}){
  if(await existing(plan))return null;
  const unlock=await claimRuntime(plan.runtimeRoot);
  const children=[],staticServers=[];let server,stopping=false,allocation;
  const cleanup=()=>{for(const child of children)stopService(child);for(const listener of staticServers){listener.close();listener.closeAllConnections?.();}};
  const releaseOwnership=async()=>{
    for(let attempt=0;attempt<100;attempt++){
      if(children.every(child=>!child.pid||child.exitCode!==null||child.signalCode!==null||!pidIsAlive(child.pid))){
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
      if(stopping)return;
      stopping=true;
      // Stop accepting new requests. Let in-flight saves and downloads finish
      // before the 'close' handler stops the business services.
      server.close();
    },100);
    await freePreviewPort(plan.port);
    allocation=await allocateBackendBindings(plan);
    const ports=Object.fromEntries(Object.entries(allocation.bindings).filter(([id])=>id!=='planhub').map(([id,binding])=>[id,binding.port]));
    const portFile=path.join(plan.runtimeRoot,'native-ports.json');await noPreviewLinks(portFile);
    const portRecord={schemaVersion:1,pid:process.pid,instanceId:runtime.identity.instanceId,lease:unlock.lease,configId:plan.configId,ports,processes:{}};
    await saveRuntimeJson(portFile,portRecord);
    for(const [id,binding] of Object.entries(allocation.bindings)){
      if(id==='planhub')continue;
      const release=plan.releases[id];
      console.log('正在启动 '+id+'，本机端口 '+binding.port+'。');
      if(binding.type==='static'){
        const listener=createServer({root:plan.runtimeRoot,portalRoot:release.payload,applications:{}});
        staticServers.push(listener);await allocation.reservations.get(id).release();await listen(listener,binding.port);portRecord.processes[id]=process.pid;continue;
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
      await allocation.reservations.get(id).release();
      const child=startService(plan.python,portablePythonArguments(spec.args,release),{cwd:release.payload,env:spec.env,logDirectory});children.push(child);
      portRecord.processes[id]=child.pid;
      let failed=false;
      child.once('error',()=>{failed=true;});
      child.once('exit',()=>{failed=true;if(server?.listening&&!stopping){console.error(id+' exited. Stopping this preview process set.');stop();}});
      await saveRuntimeJson(portFile,portRecord);
      const started=Date.now();let ready=false;
      while(!failed&&Date.now()-started<serviceTimeoutMs){
        try{
          // Ownership is checked before health: SOP health includes a proxy key.
          if(verifyNativeListener(child,binding.port)){await checkService(id,binding,plan.config);ready=true;break;}
        }catch(error){if(error.code==='PREVIEW_PORT_OWNERSHIP')throw error;}
        await delay(250);
      }
      if(!ready||failed)throw new Error(id+' did not start. See '+logDirectory);
      console.log(id+' ready (loopback port '+binding.port+', PID '+child.pid+', '+(Date.now()-started)+' ms).');
    }
    await saveRuntimeJson(portFile,portRecord);
    const portal=createContainerPortal(plan.releases.planhub.payload,allocation.bindings,plan.config,{root:plan.runtimeRoot,runtime});
    await registerPortal(plan.runtimeRoot,runtime);
    server=await startLocalPreviewPortal(portal,plan.config,{port:plan.port,host:'127.0.0.1',allowControl:true});
    server.runtime=runtime;
    server.once('close',finalize);
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
    if(children.some(child=>child.exitCode!==null||child.signalCode!==null)||!await existing(plan,runtime.identity)){
      throw new Error('A preview service exited during startup. See '+path.join(plan.runtimeRoot,'logs'));
    }
    return server;
  }catch(error){stop();if(allocation)await Promise.allSettled([...allocation.reservations.values()].map(reservation=>reservation.release()));await finalize();throw error;}
}
export async function startNativePreview(packageRoot,runtimeRoot,{settleMs=3000,timeoutMs=600000}={}){
  const plan=await loadNativePlan(packageRoot,runtimeRoot);
  if(await existing(plan)){console.log('Local preview is already running: '+LOCAL_PREVIEW_ORIGIN+'/');return {reused:true,port:plan.port};}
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
    console.log('Local preview: '+LOCAL_PREVIEW_ORIGIN+'/');console.log('Data and logs: '+plan.runtimeRoot);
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
  return Object.values(record?.processes??{}).some(pid=>pid!==record.pid&&pidIsAlive(pid));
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
  const sameSettings=previous?.preview?.sourceConfigHash===sourceConfigHash&&previous.preview.user===user;
  const config=sameSettings?previous:{...source,publicOrigin:LOCAL_PREVIEW_ORIGIN,listenAddress:'127.0.0.1',port:PORT,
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
  const running=await probePortal(PORT),workspace=await workspaceId(runtimeRoot);
  if(running&&running.workspaceId!==workspace)throw new Error('Port belongs to a different workbench or snapshot. It was left running.');
  const previousReceipt=await readOptionalJson(receiptFile);
  const lastConfirmed=previousReceipt?.confirmedAt?previousReceipt:previousReceipt?.lastConfirmed;
  let switchedAt;
  const reused=running?.configId===plan.configId;
  if(reused){
    console.log('已识别同配置的运行实例（PID '+running.pid+'），正在核对端口归属和各应用的健康状态。');
    if(!await existing(plan))throw new Error('Preview stopped during verification. Run preview.cmd again.');
  }else{
    if(running){
      if(!previous)throw new Error('The current preview configuration is missing. The running preview was left in place.');
      await readPortRecord({runtimeRoot},running);
      console.log('新发布包已通过预检，正在停止旧服务并切换版本…');
      switchedAt=Date.now();
      await stopNativePreview(runtimeRoot);
    }else{
      console.log('门户端口未返回可识别的健康响应。正在核对端口及遗留进程记录。');
      await freePreviewPort(PORT);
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
  const current=await probePortal(PORT);
  if(!current||current.configId!==plan.configId||current.workspaceId!==workspace)throw new Error('The new preview identity could not be confirmed.');
  const receipt={schemaVersion:1,mayBeRunning:true,packageDirectory:packageRoot,versions:plan.versions,releaseSources:plan.releaseSources,configId:current.configId,instanceId:current.instanceId,confirmedAt:new Date().toISOString()};
  if(switchedAt)receipt.switchSeconds=Number(((Date.now()-switchedAt)/1000).toFixed(1));
  if(reused){
    if(previousReceipt?.instanceId===current.instanceId&&Number.isFinite(previousReceipt.switchSeconds))receipt.switchSeconds=previousReceipt.switchSeconds;
  }
  await saveRuntimeJson(receiptFile,receipt);
  console.log((reused?'该版本已在运行，已核对服务：':'已启动并核对发布包：')+path.basename(packageRoot));
  if(switchedAt)console.log('从请求停止旧服务到确认新版本就绪共 '+receipt.switchSeconds+' 秒。');
  console.log('本次试运行版本回执：'+receiptFile);
  return {reused,port:PORT,instanceId:current.instanceId};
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
