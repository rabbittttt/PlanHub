// Portal-owned loopback preview bridge. The authenticated portal stays intact.
import http from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import {headersWithoutHop,forwardRequest,reportAssetIssue} from './proxy-request.mjs';
import {validateHimaPreview} from './hima-preview.mjs';

export const LOCAL_PREVIEW_PORT=4173;
export const LOCAL_PREVIEW_ORIGIN=`http://127.0.0.1:${LOCAL_PREVIEW_PORT}`;

export function validatePreviewConfig(config,{allowLegacy=false}={}){
  const preview=config?.preview;
  const port=LOCAL_PREVIEW_PORT;
  const originMatches=config?.publicOrigin==='http://127.0.0.1:'+port&&config?.port===port;
  const legacyMatches=allowLegacy&&[4174,port+1].includes(config?.port)&&config?.publicOrigin==='http://127.0.0.1:'+config.port;
  if(!preview||typeof preview!=='object'||Array.isArray(preview)||preview.schemaVersion!==1||(!originMatches&&!legacyMatches)||config.listenAddress!=='127.0.0.1')throw new Error('Local preview requires schema 1 and '+LOCAL_PREVIEW_ORIGIN+' bound to 127.0.0.1.');
  if(typeof preview.user!=='string'||preview.user.length>100||!/^([A-Za-z0-9_.-]+\\[A-Za-z0-9_.-]+|[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+)$/.test(preview.user))throw new Error('Local preview requires the launching Windows account or its SID identity.');
  if(typeof preview.sourceDirectory!=='string'||!preview.sourceDirectory.trim()||/[\x00-\x1f\x7f]/.test(preview.sourceDirectory)||typeof preview.createdAt!=='string'||!Number.isFinite(Date.parse(preview.createdAt)))throw new Error('Local preview requires snapshot source metadata.');
  if(typeof config.proxySecret!=='string'||!/^[A-Za-z0-9_-]{32,}$/.test(config.proxySecret))throw new Error('Local preview requires its own server-side proxy secret.');
  if(config.previewGatewayOrigin!=null){
    const url=new URL(config.previewGatewayOrigin);
    if(!['http:','https:'].includes(url.protocol)||url.origin!==config.previewGatewayOrigin||url.origin===LOCAL_PREVIEW_ORIGIN)
      throw new Error('previewGatewayOrigin must be the exact external workbench origin.');
  }
  validateHimaPreview(config);
  return preview;
}

function withoutTransportIdentity(headers,{allowControl=false}={}){
  const result=headersWithoutHop(headers);
  for(const name of Object.keys(result))if((name.startsWith('x-planhub-')&&!(allowControl&&name==='x-planhub-control'))||name.startsWith('x-config-')||name.startsWith('x-sop-')||name.startsWith('x-forwarded-')||name==='forwarded')delete result[name];
  return result;
}

function permitted(request,config){
  const names=request.rawHeaders.filter((_,index)=>index%2===0).map(name=>name.toLowerCase());
  if(names.filter(name=>name==='host').length!==1||['origin','sec-fetch-site'].some(key=>names.filter(name=>name===key).length>1))return false;
  if(request.headers.host!==new URL(config.publicOrigin).host)return false;
  if(request.headers.origin!==undefined&&request.headers.origin!==config.publicOrigin)return false;
  if(request.headers['sec-fetch-site']!==undefined&&!['none','same-origin','same-site'].includes(request.headers['sec-fetch-site']))return false;
  return typeof request.url==='string'&&request.url.startsWith('/')&&!request.url.startsWith('//');
}

// Same employee comparison as SOP. Verify the existing gateway credential before using
// the authenticated principal. Never accept an account from a frame as proof.
function gatewayEmployee(request,config){
  if(!config.previewGatewayOrigin||request.socket.remoteAddress!=='127.0.0.1')return null;
  const headers=request.headersDistinct;
  const keys=headers['x-planhub-key'];
  if(keys?.length!==1)return null;
  const secret=config.proxySecret;
  const actual=Buffer.from(keys[0]), expected=Buffer.from(secret);
  if(actual.length!==expected.length||!timingSafeEqual(actual,expected))return null;
  if(headers['x-planhub-user']?.length!==1||headers.host?.length!==1||
     headers.origin?.length>1||headers['sec-fetch-site']?.length>1)return null;
  if(headers.host[0]!==new URL(config.previewGatewayOrigin).host)return null;
  if(headers.origin && headers.origin[0]!==config.previewGatewayOrigin)return null;
  if(!['GET','HEAD'].includes(request.method)&&!headers.origin)return null;
  const login=headers['x-planhub-user'][0];
  if(login.length>100||!/^(?:[a-z0-9_.-]+\\[a-z0-9_.-]+|[a-z0-9_.+-]+@[a-z0-9_.-]+|[a-z0-9_.-]+)$/i.test(login))return null;
  const employee=login.split('\\').at(-1).split('@')[0];
  return /^([a-z0-9][a-z0-9_.-]*)$/i.test(employee)&&employee.toLowerCase()!=='local-debug'?employee:null;
}

// A transparent HTTP forwarder may preserve the external host or rewrite
// it to the upstream. Neither the host nor a client-supplied header is proof.
function windowsRequestIssue(request,config){
  if(!config.previewGatewayOrigin)return 'missing_gateway_origin';
  if(request.socket.remoteAddress!=='127.0.0.1')return 'non_loopback_peer';
  if(!request.url.startsWith('/')||request.url.startsWith('//'))return 'invalid_url';
  const h=request.headersDistinct;
  if(h['x-planhub-user']||h['x-planhub-key'])return 'forged_identity_headers';
  if(h.host?.length!==1||h.origin?.length>1||h.authorization?.length>1||
    h['sec-fetch-site']?.length>1)return 'duplicate_headers';
  const origins=[config.previewGatewayOrigin,config.publicOrigin];
  if(!origins.some(value=>new URL(value).host===h.host[0]))return 'host_mismatch';
  if(h.origin&&!origins.includes(h.origin[0]))return 'origin_mismatch';
  if(!['GET','HEAD'].includes(request.method)&&(!h.origin||h['sec-fetch-site']?.[0]==='cross-site'))return 'cross_site_write';
  return null;
}
function safeHttpMethod(method){
  return ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'].includes(method)?method:'OTHER';
}

// Serve the static shell without a challenge. Registry fetches authenticate in both layouts.
function shellRequest(request){
  const path=request.url.split('?',1)[0];
  return ['GET','HEAD'].includes(request.method)&&
    (/^\/(?:index\.html)?$/.test(path)||/^\/(?:js\/[\w-]+\.js|css\/[\w-]+\.css|assets\/[\w-]+\.(?:png|svg|ico))$/.test(path));
}

export function createLocalPreviewGateway({config,targetPort,allowControl=false,debug=false,authenticate,serveShell,hima}){
  const preview=validatePreviewConfig(config);
  if(!Number.isInteger(targetPort)||targetPort<1||targetPort>65535)throw new Error('Invalid authenticated preview portal port.');
  const active=new Set();
  const windows=!debug&&preview.mode==='direct'&&config.windowsPreviewDomain!==undefined;
  const server=http.createServer(windows?{maxHeaderSize:98304}:{},async (request,response)=>{
    const send=(status,message)=>{
      if(response.headersSent){response.destroy();return;}
      reportAssetIssue(request,'gateway',status,'text/plain');
      response.writeHead(status,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
      response.end(request.method==='HEAD'?undefined:message);
    };
    const direct=preview.mode==='direct';
    const control=allowControl&&['/api/portal/health','/api/portal/stop','/api/portal/update-applications'].includes(request.url);
    let actor=preview.user;
    let fromHima=false;
    if(debug){
      const publicOrigin='http://127.0.0.1:'+request.socket.localPort;
      if(!direct||request.socket.remoteAddress!=='127.0.0.1'||!permitted(request,{publicOrigin}))actor=null;
      else actor='local-debug';
    }else if(direct&&!control){
      if(windows){
        const issue=!authenticate?'no_authenticator':windowsRequestIssue(request,config);
        if(issue){
          console.warn('[windows-auth] status=403 reason=%s method=%s',issue,safeHttpMethod(request.method));
          actor=null;
        }else {
          if(serveShell&&shellRequest(request)){
            if(hima)request.himaFrame=hima.open(request);
            return serveShell(request,response);
          }
          if(hima&&request.url==='/api/planhub/hima')return hima.bind(request,response);
          const employee=hima?.resolve(request,response);
          if(employee===null)return send(403,'HIMA 会话无效或无权访问');
          fromHima=employee!==undefined;
          try{actor=fromHima?employee:await authenticate(request,response);}
          catch{return send(503,'Windows 身份核验暂不可用。');}
          if(response.destroyed)return;
          if(actor===401){
            request.resume();
            response.setHeader('PlanHub-Session','required');
            return send(401,'工作台会话不可用');
          }
          if(actor===503)return send(503,'Windows 身份核验暂不可用。');
          if(typeof actor!=='string')actor=null;
        }
      }else actor=gatewayEmployee(request,config);
    }else if(!permitted(request,config))actor=null;
    if(!actor){
      request.resume();
      send(403,direct?'请从 B 机 preview.cmd 打开的本机入口或已认证工作台进入。':'Use the local preview address on this computer.');
      return;
    }
    const headers=withoutTransportIdentity(request.headers,{allowControl:control});
    if(fromHima){
      delete headers.cookie;
      delete headers.referer;
    }
    if(direct&&!control){
      delete headers.authorization;
      if(headers.origin)headers.origin=config.publicOrigin;
      if(headers['sop-frame-identity']){
        try{
          const frame=JSON.parse(decodeURIComponent(headers['sop-frame-identity']));
          if(headers['sop-frame-identity'].length>4096||typeof frame.account!=='string'||
             frame.account.toLowerCase()!==actor.toLowerCase())throw new Error();
        }catch{request.resume();send(403,'Account mismatch');return;}
      }
    }
    headers.host=new URL(config.publicOrigin).host;
    headers['x-planhub-key']=config.proxySecret;
    headers['x-planhub-user']=actor;
    const downstream=incoming=>{
      const clean=withoutTransportIdentity(incoming);
      if(windows){
        delete clean['www-authenticate'];
        if(fromHima){
          delete clean['set-cookie'];
          clean['referrer-policy']='no-referrer';
        }
        if(clean['set-cookie']){
          clean['set-cookie']=[...(response.getHeader('set-cookie')||[])].concat(
            clean['set-cookie'].filter(c=>!/^PlanHubWin(?:Session|Round)=/i.test(c)));
        }
        clean['cache-control']='private, no-store';
      }
      return clean;
    };
    const upstream=forwardRequest(request,response,{hostname:'127.0.0.1',port:targetPort,path:request.url,headers},send,downstream);
    active.add(upstream);upstream.once('close',()=>active.delete(upstream));
  });
  // A browser can preconnect without sending an HTTP request. Node's idle
  // connection cleanup can miss these sockets when the listener closes.
  const preconnections = new Set();
  server.on('connection', socket => {
    preconnections.add(socket);
    socket.once('close', () => preconnections.delete(socket));
  });
  server.on('request', request => preconnections.delete(request.socket));
  server.drainPreview = done => {
    server.close(done);
    for (const socket of preconnections) {
      if (socket.bytesRead === 0) socket.destroy();
    }
    server.closeIdleConnections();
  };
  server.on('upgrade',(_request,socket)=>socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  server.on('connect',(_request,socket)=>socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  server.once('close',()=>{for(const upstream of active)upstream.destroy();});
  return server;
}

function listen(server,port,host){return new Promise((resolve,reject)=>{const fail=error=>{server.removeListener('listening',ready);reject(error);};const ready=()=>{server.removeListener('error',fail);resolve();};server.once('error',fail);server.once('listening',ready);server.listen(port,host);});}

export async function startLocalPreviewPortal(portal,config,{port=4173,host='0.0.0.0',allowControl=false,authenticate}={}){
  validatePreviewConfig(config);
  await listen(portal,0,'127.0.0.1');
  const server=createLocalPreviewGateway({config,targetPort:portal.address().port,allowControl,authenticate,serveShell:portal.serveShell,hima:portal.hima});
  const debug=config.preview.mode==='direct' ? createLocalPreviewGateway({config,targetPort:portal.address().port,debug:true}) : null;
  const stopPortal=()=>{
    if(debug?.listening) debug.drainPreview(()=>portal.close());
    else {portal.close();portal.closeAllConnections?.();}
  };
  server.once('close',stopPortal);
  portal.once('close',()=>{
    if(debug?.listening){debug.close();debug.closeAllConnections();}
    server.close();server.closeAllConnections?.();
  });
  try{
    if(debug){
      await listen(debug,0,'127.0.0.1');
      server.debugPort=debug.address().port;
    }
    await listen(server,port,host);
    // This is a server-side diagnostic handle, never serialized to a browser.
    server.authenticatedPortal=portal;
    return server;
  }catch(error){stopPortal();throw error;}
}
