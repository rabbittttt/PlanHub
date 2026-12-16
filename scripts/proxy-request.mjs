import http from 'node:http';

export const PROXY_IDLE_TIMEOUT_MS = 120_000;

export function headersWithoutHop(headers) {
  const result={...headers};
  const hop=['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade',...(headers.connection||'').split(',').map(s=>s.trim().toLowerCase())];
  for(const key of hop)delete result[key];
  return result;
}
export function proxyRequest(request,response,app,upstreamPath,send) {
  const target=new URL(app.target);
  const headers=headersWithoutHop(request.headers);
  // Keep public Host + Origin paired: the original application's same-origin check remains effective.
  for(const key of Object.keys(headers))if(key.startsWith('x-sop-')||key.startsWith('x-config-')||key.startsWith('x-planhub-')||key.startsWith('x-forwarded-')||key==='forwarded')delete headers[key];
  Object.assign(headers,app.headersForRequest?.(request)??{});
  return forwardRequest(request,response,{hostname:target.hostname,port:target.port||80,path:upstreamPath,headers},send,request.filterProxyResponse);
}

// Older browsers without Navigation Timing responseStatus read our first metric.
// A second loopback preview hop may have already attached the same status.
export function frameTiming(request,status,previous) {
  if(request.method!=='GET'||request.headers['sec-fetch-dest']!=='iframe')return previous;
  const metric='planhub-document;desc="'+status+'"';
  if(!previous)return metric;
  return previous.split(',',1)[0]===metric?previous:metric+', '+previous;
}

export function forwardRequest(request,response,options,send,responseHeaders=headersWithoutHop) {
  const upstream=http.request({...options,method:request.method},incoming=>{
    const headers=responseHeaders(incoming.headers);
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
