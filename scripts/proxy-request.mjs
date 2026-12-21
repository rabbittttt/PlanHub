import http from 'node:http';

export const PROXY_IDLE_TIMEOUT_MS = 120_000;

export function headersWithoutHop(headers) {
  const result={...headers};
  const hop=['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade',...(headers.connection||'').split(',').map(s=>s.trim().toLowerCase())];
  for(const key of hop)delete result[key];
  return result;
}
// Log only enumerated fields and the configured app ID. A child URL can
// contain an active session path, and its query can include business data.
const assetKinds = new Map([
  ['style',/^text\/css$/],['script',/^(?:text|application)\/(?:javascript|ecmascript)$/],
  ['image',/^image\//],['font',/^(?:font\/|application\/(?:font-|x-font-|octet-stream))/]
]);
const extensions = new Map(Object.entries({
  css:'style',js:'script',mjs:'script',png:'image',jpg:'image',jpeg:'image',svg:'image',
  gif:'image',ico:'image',webp:'image',woff:'font',woff2:'font',ttf:'font'
}));

export function reportAssetIssue(request, appId, status, contentType) {
  if(request.method!=='GET' && request.method!=='HEAD')return;
  const dest=request.headers['sec-fetch-dest'];
  const extension=/\.([a-z0-9]{2,5})$/i.exec(request.url.split('?',1)[0])?.[1].toLowerCase();
  const kind=assetKinds.has(dest)?dest:extensions.get(extension);
  if(!kind || (status<400 && status!==200))return;
  const type=String(contentType??'').split(';',1)[0].trim().toLowerCase();
  if(status===200 && assetKinds.get(kind).test(type))return;
  const reason=status===200?'mime':'http';
  const mime=/^[a-z-]{1,14}\/[a-z0-9+.-]{1,32}$/.test(type)?type:'unknown';
  console.warn('[asset] app=%s kind=%s status=%d reason=%s type=%s',appId,kind,status,reason,mime);
}

export function proxyRequest(request,response,app,upstreamPath,send,appId) {
  const target=new URL(app.target);
  const headers=headersWithoutHop(request.headers);
  // Keep public Host + Origin paired: the original application's same-origin check remains effective.
  for(const key of Object.keys(headers))if(key.startsWith('x-sop-')||key.startsWith('x-config-')||key.startsWith('x-planhub-')||key.startsWith('x-forwarded-')||key==='forwarded')delete headers[key];
  Object.assign(headers,app.headersForRequest?.(request)??{});
  return forwardRequest(request,response,{hostname:target.hostname,port:target.port||80,path:upstreamPath,headers},send,headersWithoutHop,appId);
}

// Older browsers without Navigation Timing responseStatus read our first metric.
// A second loopback preview hop may have already attached the same status.
export function frameTiming(request,status,previous) {
  if(request.method!=='GET'||request.headers['sec-fetch-dest']!=='iframe')return previous;
  const metric='planhub-document;desc="'+status+'"';
  if(!previous)return metric;
  return previous.split(',',1)[0]===metric?previous:metric+', '+previous;
}

export function forwardRequest(request,response,options,send,responseHeaders=headersWithoutHop,appId) {
  const upstream=http.request({...options,method:request.method},incoming=>{
    const headers=responseHeaders(incoming.headers);
    if(appId)reportAssetIssue(request,appId,incoming.statusCode,headers['content-type']);
    if(response.hasHeader('Cache-Control'))headers['cache-control']=response.getHeader('Cache-Control');
    const timing=frameTiming(request,incoming.statusCode,headers['server-timing']);
    if(timing)headers['server-timing']=timing;
    response.writeHead(incoming.statusCode,headers);
    incoming.on('error',()=>response.destroy());
    incoming.pipe(response);
  });
  upstream.setTimeout(PROXY_IDLE_TIMEOUT_MS,()=>upstream.destroy(new Error('Independent service timeout')));
  upstream.on('error',()=>{
    if(response.headersSent){response.destroy();return;}
    const timing=frameTiming(request,502);
    if(timing)response.setHeader('Server-Timing',timing);
    send(502,'Independent application unavailable; start its service or check integration configuration');
  });
  request.on('aborted',()=>upstream.destroy());
  response.on('close',()=>{if(!response.writableEnded)upstream.destroy();});
  request.pipe(upstream);
  return upstream;
}
