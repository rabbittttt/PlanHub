import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import {isIPv4} from 'node:net';

// Optional on the direct Windows preview only. HTTP.sys can reserve the
// whole public port, so Node keeps its control and upstream on loopback + 1.
export function previewEndpoint(source,port){
  if(source.windowsPreviewDomain!==undefined){
    const domain=source.windowsPreviewDomain;
    if(typeof domain!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,14}$/.test(domain)||
       domain.toLowerCase()===os.hostname().split('.')[0].toLowerCase())
      throw new Error('windowsPreviewDomain must be the Windows domain, not the computer name.');
    const url=new URL(source.publicOrigin);
    if(!['http:','https:'].includes(url.protocol)||url.origin!==source.publicOrigin||
       !isIPv4(url.hostname)||/^(0|127)\./.test(url.hostname)||url.port===String(port+1))
      throw new Error('Set publicOrigin to the exact intranet IPv4 origin, without a path. Reserve the next loopback port for the portal.');
    port++;
  }
  return {port,listenAddress:'127.0.0.1',publicOrigin:'http://127.0.0.1:'+port};
}

export async function launchWindowsEntry(plan,key,onFailure){
  const directory=path.join(plan.packageRoot,'launcher');
  const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const child=spawn(shell,['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',path.join(directory,'windows-entry.ps1')],{
    windowsHide:true,cwd:directory,stdio:['pipe','pipe','inherit']
  });
  const output=createInterface({input:child.stdout});
  const error=new Error('Windows 认证入口未能启动。请核对本机地址、端口占用和 HTTP.sys 注册权限，详见 launcher 日志。');
  let ready=false,failed=false;
  const startup=new Promise((resolve,reject)=>{
    const fail=()=>{
      if(failed)return;
      failed=true;
      if(ready)onFailure();else reject(error);
    };
    child.on('error',fail);
    child.stdin.on('error',fail);
    child.once('exit',fail);
    output.on('line',line=>{
      if(line==='READY'){ready=true;resolve();}
      else console.error(line);
    });
    // Private pipe only. No identity token on disk, in logs or command lines.
    child.stdin.write([plan.gatewayOrigin,plan.config.windowsPreviewDomain,plan.port,key].join('\n')+'\n');
  });
  const timer=setTimeout(()=>child.kill(),30000);
  try{await startup;}
  catch(e){child.kill();throw e;}
  finally{clearTimeout(timer);}
  return child;
}
