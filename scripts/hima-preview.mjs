import {randomBytes} from 'node:crypto';

// Opt-in for an intranet Windows preview whose operator accepts impersonation
// risk. The parent reports an employee, it does not prove identity to the
// server. Never enable this based on an address, role or client flag alone.
export function validateHimaPreview(config){
  if(config.himaPostMessage===undefined || config.himaPostMessage===false)return;
  if(config.himaPostMessage!==true)throw new Error('himaPostMessage must be a boolean.');
  if(config.preview?.mode!=='direct')return;
  if(!config.windowsPreviewDomain)throw new Error('HIMA embedding requires windowsPreviewDomain for direct access.');
}

const token=()=>randomBytes(24).toString('hex');
const ttl=8*60*60*1000;
const prefix='/hima-apps/';

// One frame per embedded document. HTTP intranet frames cannot rely on
// third-party cookies. Keep portal credentials out of child paths, and issue
// a different temporary path for each granted app. Normal ACLs still apply.
export function createHimaPreview(appIds,allows,clock=Date.now){
  const frames=new Map(),sessions=new Map(),routes=new Map();
  function clear(frame){
    sessions.delete(frame.session);
    for(const key of frame.paths.values())routes.delete(key);
    frame.paths.clear();
    frame.actor=frame.session=null;
  }
  function close(key,frame){
    clear(frame);
    frames.delete(key);
  }
  function open(req){
    // An HTTPS parent embedding an HTTP workbench may send neither Referer
    // nor Fetch Metadata. A shell ticket alone never selects an account.
    // The portal distinguishes an embedded window from direct navigation.
    const dest=req.headers['sec-fetch-dest'];
    const refresh=dest==='empty' && req.headers['sec-fetch-site']==='same-origin' &&
      req.headers['x-planhub-hima-refresh']==='1';
    if(req.method!=='GET'||!/^\/(?:index\.html)?(?:\?|$)/.test(req.url)||
       (dest!==undefined && dest!=='iframe' && dest!=='frame' && !refresh))return null;
    const now=clock();
    for(const [key,frame] of frames)if(frame.until<=now)close(key,frame);
    if(frames.size>=4096){
      // Direct visits without Fetch Metadata may leave unused tickets.
      // Reclaim the oldest unused one without disturbing an active session.
      const pending=Array.from(frames).find(([,frame])=>frame.sequence===0);
      if(!pending)return null;
      close(...pending);
    }
    const ticket=token();
    frames.set(ticket,{until:now+ttl,sequence:0,paths:new Map()});
    return {ticket};
  }
  function bind(req,res){
    const send=(status,data)=>{
      req.resume();
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'private, no-store'});
      res.end(data?JSON.stringify(data):undefined);
    };
    const h=req.headers;
    const ticket=h['x-planhub-hima-ticket'],frame=frames.get(ticket);
    if(!frame||frame.until<=clock()||!h.origin||(h['sec-fetch-site']&&h['sec-fetch-site']!=='same-origin')||
       h['transfer-encoding']||Number(h['content-length']||0)!==0)return send(403);
    if(req.method==='DELETE'){
      close(ticket,frame);
      return send(204);
    }
    const sequence=Number(h['x-planhub-hima-sequence']);
    if(req.method!=='POST'||!Number.isSafeInteger(sequence)||sequence<=frame.sequence)return send(403);
    frame.sequence=sequence;
    clear(frame);
    const account=h['x-planhub-hima-account']?.toLowerCase();
    if(!account)return send(204);
    if(!/^[a-z0-9][a-z0-9_.-]{0,99}$/.test(account)||account==='local-debug')return send(403);
    frame.actor=account;
    frame.session=token();
    sessions.set(frame.session,frame);
    return send(200,{account,session:frame.session});
  }
  function pathsFor(frame){
    for(const id of appIds){
      if(!allows(frame.actor,id)){
        routes.delete(frame.paths.get(id));
        frame.paths.delete(id);
      }else if(!frame.paths.has(id)){
        const key=token();
        frame.paths.set(id,key);
        routes.set(key,{id,frame});
      }
    }
    return Object.fromEntries(frame.paths);
  }
  function resolve(req,res){
    const key=req.headers['x-planhub-hima-session'];
    if(key!==undefined){
      const frame=sessions.get(key);
      if(!frame||frame.until<=clock()){
        if(req.method==='GET' && req.url==='/config/apps.json')res.setHeader('PlanHub-Session','hima-expired');
        return null;
      }
      if(req.url==='/config/apps.json'&&req.method==='GET'){
        res.setHeader('PlanHub-Hima-Paths',JSON.stringify(pathsFor(frame)));
      }else if(req.url!=='/api/planhub/access')return null;
      return frame.actor;
    }
    if(!req.url.startsWith(prefix))return undefined;
    const match=/^\/hima-apps\/([a-f0-9]{48})(\/([a-z][a-z0-9-]*)\/.*)$/.exec(req.url);
    const route=match&&routes.get(match[1]);
    if(!route||route.id!==match[3]||route.frame.until<=clock()||
       req.headers['sec-fetch-dest']==='document'||!allows(route.frame.actor,route.id))return null;
    req.url=match[2];
    return route.frame.actor;
  }
  return {open,bind,resolve};
}
