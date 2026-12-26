import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {randomBytes} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

// The existing external forwarder owns the public address. Neither changing
// authentication mode nor enabling Windows should move the preview socket.
export function previewEndpoint(source,port){
  if(source.windowsPreviewDomain!==undefined){
    const domain=source.windowsPreviewDomain;
    if(typeof domain!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,14}$/.test(domain)||
       domain.toLowerCase()===os.hostname().split('.')[0].toLowerCase())
      throw new Error('windowsPreviewDomain must be the Windows domain, not the computer name.');
    const url=new URL(source.publicOrigin);
    if(!['http:','https:'].includes(url.protocol)||url.origin!==source.publicOrigin||
       /^(localhost|127\.|0\.|.*\.invalid$|\[::1\])/i.test(url.hostname))
      throw new Error('Set publicOrigin to the exact external workbench origin without a path.');
  }
  return {port,listenAddress:'127.0.0.1',publicOrigin:'http://127.0.0.1:'+port};
}

export async function launchWindowsEntry(plan,onFailure){
  const directory=path.join(plan.packageRoot,'launcher');
  const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const child=spawn(shell,['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',path.join(directory,'windows-entry.ps1')],{
    windowsHide:true,cwd:directory,stdio:['pipe','pipe','inherit']
  });
  const output=createInterface({input:child.stdout});
  const error=new Error('Windows 身份核验不可用，请检查 launcher 日志。');
  const waiting=new Map();
  let ready=false,failed=false;
  const startup=new Promise((resolve,reject)=>{
    const fail=()=>{
      if(failed)return;
      failed=true;
      for(const done of waiting.values())done(null);
      if(ready)onFailure();else reject(error);
    };
    child.on('error',fail);
    child.stdin.on('error',fail);
    child.once('exit',fail);
    output.on('line',line=>{
      if(line==='READY'){ready=true;resolve();return;}
      const [id,...fields]=line.split(' ');
      waiting.get(id)?.(fields);
    });
    child.stdin.write(plan.config.windowsPreviewDomain+'\n');
  });
  const timer=setTimeout(()=>child.kill(),30000);
  try{await startup;}
  catch(e){child.kill();throw e;}
  finally{clearTimeout(timer);}
  child.cancel=id=>{if(!failed)child.stdin.write(id+' -\n');};
  child.step=(id,input)=>new Promise(resolve=>{
    if(failed||waiting.size>=256||waiting.has(id))return resolve(null);
    const timeout=setTimeout(()=>{waiting.delete(id);child.cancel(id);console.warn('[windows-auth] status=503 reason=worker_timeout');resolve(null);},15000);
    waiting.set(id,fields=>{clearTimeout(timeout);waiting.delete(id);resolve(fields);});
    child.stdin.write(id+' '+input+'\n');
  });
  return child;
}

const sessionName='PlanHubWinSession', roundName='PlanHubWinRound';
const cookieParts=value=>(value||'').split(';').map(item=>item.trim()).filter(Boolean);
function readCookie(cookies,name){
  const matches=cookies.filter(item=>item.startsWith(name+'='));
  return matches.length===1?matches[0].slice(name.length+1):null;
}

// A proxy may switch or pool connections. Neither a partial negotiation
// nor a verified account can be keyed by the upstream socket.
export function windowsAuth(worker,origin,clock=Date.now,{log=console.warn}={}){
  const sessions=new Map(), challenges=new Map();
  const secureCookie=origin.startsWith('https:')?1:0;
  const attributes='; Path=/; HttpOnly; '+(secureCookie?'Secure; SameSite=None; Partitioned':'SameSite=Lax');
  const safeDest=value=>['empty','document','iframe','frame'].includes(value)?value:value?'other':'none';
  const safeReason=value=>typeof value==='string'&&/^[a-z0-9_:-]{1,64}$/i.test(value)?value:'worker_denied';
  const authScheme=value=>{
    const prefix=/^([a-z]+)\b/i.exec(value)?.[1]?.toLowerCase();
    return ['basic','ntlm','bearer','digest','negotiate'].includes(prefix)?prefix:'other';
  };
  const retryableDenial=reason=>
    reason.startsWith('sspi_0x')||
    ['local_machine_account','missing_domain_prefix','domain_mismatch',
      'not_authenticated','anonymous_identity','guest_identity','system_identity',
      'reserved_account','invalid_employee_format','invalid_employee',
      'employee_rejected','worker_denied'].includes(reason);
  function report(status,reason,phase,roundCookie,dest){
    log(`[windows-auth] status=${status} reason=${reason} phase=${phase} roundCookie=${roundCookie} secureCookie=${secureCookie} dest=${safeDest(dest)}`);
    return status;
  }
  function expire(id){
    const round=challenges.get(id);
    if(!round)return;
    clearTimeout(round.timer);
    challenges.delete(id);
    worker.cancel(id);
  }
  return async function authenticate(request,response){
    const cookies=cookieParts(request.headers.cookie);
    const sessionId=readCookie(cookies,sessionName);
    const session=sessions.get(sessionId);
    // Only standalone portal code requests negotiation. An embedded fetch
    // has Sec-Fetch-Dest: empty, so the explicit login header matters.
    // This flag controls the browser prompt only. It never grants access.
    const login=request.method==='GET' && request.url==='/config/apps.json' &&
      request.headers['x-planhub-login']==='windows' &&
      !['iframe','frame'].includes(request.headers['sec-fetch-dest']);
    const authorization=login && request.headers.authorization;
    // Strip portal-only credentials before forwarding to any application.
    delete request.headers.authorization;
    const keep=cookies.filter(c=>![sessionName,roundName].includes(c.split('=',1)[0])).join('; ');
    if(keep)request.headers.cookie=keep;
    else delete request.headers.cookie;
    if(!authorization && session && session.expires>clock())return session.employee;
    if(!login)return 401;
    const challenge=token=>{
      response.setHeader('WWW-Authenticate',token?'Negotiate '+token:'Negotiate');
      return 401;
    };
    if(!authorization)return challenge();
    const pending=readCookie(cookies,roundName);
    const previous=challenges.get(pending);
    const roundCookie=pending===null?'absent':previous?'matched':'unknown';
    const phase=previous?'continue':'initial';
    const dest=request.headers['sec-fetch-dest'];
    const match=/^Negotiate ([a-z0-9+/]{1,90000}={0,2})$/i.exec(authorization);
    if(!match)return report(403,'bad_auth_scheme:'+authScheme(authorization),phase,roundCookie,dest);
    const id=previous?pending:randomBytes(16).toString('hex');
    if(previous){
      clearTimeout(previous.timer);
      challenges.delete(id);
    }
    const reply=await worker.step(id,match[1]);
    if(!reply)return report(503,'worker_unavailable',phase,roundCookie,dest);
    if(reply[0]==='CONTINUE'){
      if((previous?.count??0)>=4 || challenges.size>=256){worker.cancel(id);return report(403,'too_many_rounds',phase,roundCookie,dest);}
      const timer=setTimeout(()=>expire(id),30000);
      timer.unref();
      challenges.set(id,{timer,count:(previous?.count??0)+1});
      response.setHeader('Set-Cookie',roundName+'='+id+attributes+'; Max-Age=30');
      return challenge(reply[1]);
    }
    if(reply[0]!=='OK'||!reply[1]||!/^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(reply[1])||reply[1].toLowerCase()==='local-debug'){
      const reason=reply[0]!=='OK'?safeReason(reply[1]):'invalid_employee';
      if(pending!==null)response.setHeader('Set-Cookie',roundName+'='+attributes+'; Max-Age=0');
      if(retryableDenial(reason)){
        report(401,reason,phase,roundCookie,dest);
        return challenge();
      }
      return report(403,reason,phase,roundCookie,dest);
    }
    const [,employee,finalToken]=reply;
    if(finalToken)response.setHeader('WWW-Authenticate','Negotiate '+finalToken);
    const key=randomBytes(32).toString('hex');
    sessions.delete(sessionId);
    if(sessions.size>=4096)sessions.delete(sessions.keys().next().value);
    sessions.set(key,{employee,expires:clock()+8*60*60*1000});
    response.setHeader('Set-Cookie',[sessionName+'='+key+attributes,roundName+'='+attributes+'; Max-Age=0']);
    return employee;
  };
}
