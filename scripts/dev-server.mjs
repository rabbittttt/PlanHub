import http from 'node:http';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {loadAppIntegrations, publicFile, STATIC_MIME_TYPES} from './app-integrations.mjs';
import {proxyRequest,frameTiming,reportAssetIssue} from './proxy-request.mjs';
import {handlePortalControl} from './portal-instance.mjs';
import {readServicePorts} from './service-ports.mjs';
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRIVATE = new Set(['web.config', 'deploy', 'data', 'services', 'logs', 'scripts', 'tests', 'node_modules']);

function inside(base, target) {
  const relative = path.relative(base, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export function parseRequestPath(rawUrl) {
  const rawPath = rawUrl.split('?')[0];
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) throw new Error('Invalid path');
  // Validate the original string before WHATWG URL normalization can erase traversal.
  if (/%(?:2f|5c)/i.test(rawPath)) throw new Error('Encoded separator');
  const decoded = decodeURIComponent(rawPath);
  if (/[\\%:#\x00-\x1f\x7f]/.test(decoded) || decoded.includes('//')) throw new Error('Invalid path');
  const parts = decoded.split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..' || part.startsWith('.') || /[. ]$/.test(part))) throw new Error('Private path');
  return { pathname: decoded, parts };
}

// Stop accepting connections immediately, then let accepted requests finish.
const drains = new WeakMap();
export function drainServer(server, {timeoutMs=30000, onTimeout=()=>console.warn('门户关闭等待超时，未完成的请求将中断。')}={}) {
  if (drains.has(server)) return drains.get(server);
  const drained = new Promise(resolve => {
    // A keep-alive socket may become idle only after close() has begun.
    const reap = setInterval(() => server.closeIdleConnections(), 100);
    reap.unref();
    const deadline = setTimeout(() => {
      onTimeout();
      server.closeAllConnections();
    }, timeoutMs);
    deadline.unref();
    server.close(() => {
      clearInterval(reap);
      clearTimeout(deadline);
      resolve();
    });
  });
  drains.set(server, drained);
  return drained;
}

/** Actor selection belongs to the launcher. The preview UI flag never grants access. */
export function createServer(options) {
  return http.createServer(createRequestHandler(options));
}

export function createRequestHandler({
  root = PROJECT_ROOT, portalRoot = path.join(root, 'portal'), sopProxy = null, applications = null,
  runtime = null, appAccess = null, resolveActor = null, accountParentOrigin = null, localPreview = false, splitPreview = false
} = {}) {
  if (sopProxy && (!Number.isInteger(sopProxy.port) || sopProxy.port < 1 || sopProxy.port > 65535 || typeof sopProxy.secret !== 'string' || sopProxy.secret.length < 32 || !['string','function'].includes(typeof sopProxy.user) || (typeof sopProxy.user === 'string' && /[\r\n]/.test(sopProxy.user)))) throw new Error('Invalid local SOP preview configuration');
  return async (request, response) => {
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    let assetOwner = 'planhub';
    const send = (status, message, extra = {}) => {
      if(status>=400)reportAssetIssue(request,assetOwner,status,extra['Content-Type']??'text/plain');
      const body = Buffer.from(message);
      const timing = frameTiming(request, status);
      if (timing) headers['Server-Timing'] = timing;
      response.writeHead(status, { ...headers, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length, ...extra });
      response.end(request.method === 'HEAD' ? undefined : body);
    };
    if (resolveActor) {
      request.portalActor = resolveActor(request);
      if (!request.portalActor) {
        request.resume();
        return send(403, 'Use the company authenticated gateway.');
      }
    }
    let parsed;
    try { parsed = parseRequestPath(request.url); } catch { return send(400, 'Invalid or private request path'); }
    const { pathname, parts } = parsed;
    // Redirect relative to the browser URL, which may have an extra gateway
    // prefix. Keep the escaped last segment and the query byte-for-byte.
    const directoryLocation = () => request.url.replace(/^[^?]*/, rawPath =>
      './' + rawPath.slice(rawPath.lastIndexOf('/') + 1) + '/');
    if (pathname === '/api/planhub/access') {
      if (appAccess?.manage) return appAccess.manage(request, response);
      request.resume();
      return send(403, JSON.stringify({error:'无权管理应用权限'}), {'Content-Type':'application/json; charset=utf-8'});
    }
    if (pathname === '/config/apps.json') {
      if (splitPreview && request.portalActor !== 'local-debug') headers['PlanHub-Account'] = request.portalActor;
      else if (localPreview) headers['PlanHub-Local-Preview'] = '1';
      if (accountParentOrigin) headers['PlanHub-Account-Parent-Origin'] = accountParentOrigin;
    }
    if (handlePortalControl(request, response, runtime, pathname)) return;
    const proxyEntry = Object.entries(applications || {}).find(([id, app]) => app.type === 'proxy' && (parts[0] === id || app.rootRoutes.includes(pathname)));
    const configured = applications?.[parts[0]];
    const mount = configured?.type === 'static' ? configured : null;
    const isSop = sopProxy && parts[0] === 'sop';
    const appId = proxyEntry?.[0] ?? (isSop || mount ? parts[0] : null);
    if(appId)assetOwner=appId;
    if (appAccess && appId) {
      if (!appAccess.allows(request.portalActor, appId)) {
        request.resume();
        return send(403, 'Access denied', {'PlanHub-Access-Denied':'1'});
      }
      headers['Cache-Control'] = 'private, no-store';
      response.setHeader('Cache-Control', headers['Cache-Control']);
    }
    if (appId && runtime?.acceptRequest && !runtime.acceptRequest(appId, response)) {
      request.resume();
      return send(503, 'Service unavailable', {'Retry-After':'3'});
    }
    if (proxyEntry) {
      const [id, app] = proxyEntry;
      try {
        const available = app.checkAvailability ? await app.checkAvailability() : !app.startupUnavailable;
        if (!available) return send(503, 'Service unavailable');
      } catch { return send(503, 'Service unavailable'); }
      if (response.destroyed) return;
      if (pathname === '/' + id) return send(308, 'Redirecting', {Location: directoryLocation()});
      // Match the decoded ID, but remove the raw segment so escapes and queries stay intact.
      const upstreamPath = parts[0] === id && app.stripPrefix
        ? request.url.slice(request.url.indexOf('/', 1)) : request.url;
      proxyRequest(request, response, app, upstreamPath, send, id);
      return;
    }
    if (isSop) {
      if (sopProxy.available && !sopProxy.available()) return send(503, 'SOP service unavailable');
      if (pathname === '/sop') return send(308, 'Redirecting', { Location: directoryLocation() });
      const target = `http://127.0.0.1:${sopProxy.port}`;
      proxyRequest(request,response,{target,headersForRequest:()=>({
        host: new URL(target).host,
        'x-sop-proxy-key': sopProxy.secret,
        'x-sop-admin': appAccess?.canManage?.(request.portalActor) ? '1' : '0',
        'x-sop-user': typeof sopProxy.user === 'function' ? sopProxy.user(request) : sopProxy.user
      })},request.url,send,'sop');
      return;
    }
    // Local filesystem names do not restrict routes served by independent applications.
    if (parts.some(part => PRIVATE.has(part.toLowerCase()))) return send(400, 'Private path');
    if (!['GET', 'HEAD'].includes(request.method)) return send(405, 'Method not allowed', { Allow: 'GET, HEAD' });
    const base = mount?.root ?? portalRoot;
    let relativeParts = mount ? parts.slice(1) : parts;
    if (mount) {
      if (relativeParts.length === 0 && !pathname.endsWith('/')) return send(308, 'Redirecting', {Location: directoryLocation()});
      if (relativeParts.length === 0 || relativeParts.join('/') === 'index.html') relativeParts = mount.entry.split('/');
      if (!publicFile(mount, relativeParts.join('/'))) return send(404, 'Not found');
    }
    let candidate = path.join(base, ...relativeParts);
    if (!inside(base, candidate)) return send(403, 'Forbidden');
    try {
      const resolvedBase = await realpath(base);
      candidate = await realpath(candidate);
      if (!inside(resolvedBase, candidate)) return send(403, 'Forbidden');
      if (mount && !publicFile(mount, path.relative(resolvedBase, candidate).split(path.sep).join('/'))) return send(403, 'Forbidden');
      let info = await stat(candidate);
      if (info.isDirectory()) {
        if (!pathname.endsWith('/')) {
          return send(308, 'Redirecting', { Location: directoryLocation() });
        }
        candidate = await realpath(path.join(candidate, 'index.html'));
        if (!inside(resolvedBase, candidate)) return send(403, 'Forbidden');
        info = await stat(candidate);
      }
      if (!info.isFile() || !Object.hasOwn(STATIC_MIME_TYPES, path.extname(candidate).toLowerCase())) return send(404, 'Not found');
      if (request.himaFrame && !mount && candidate === path.join(resolvedBase, 'index.html')) {
        // Render the workbench's own bootstrap slot only. No child response is modified.
        const {ticket} = request.himaFrame;
        const template = await readFile(candidate, 'utf8');
        const meta = '<meta name="planhub-hima" content="' + ticket + '">';
        return send(200, template.replace('<!--planhub-hima-->', meta), {
          'Content-Type':'text/html; charset=utf-8', 'Referrer-Policy':'no-referrer', 'Cache-Control':'private, no-store'
        });
      }
      if (appAccess && !mount && path.relative(resolvedBase, candidate).toLowerCase() === path.join('config', 'apps.json')) {
        const registry = JSON.parse((await readFile(candidate, 'utf8')).replace(/^\uFEFF/, ''));
        return send(200, JSON.stringify(appAccess.registry(request.portalActor, registry)), {
          'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store'
        });
      }
      const sendHeaders = size => response.writeHead(200, {
        ...headers, 'Content-Type': STATIC_MIME_TYPES[path.extname(candidate).toLowerCase()], 'Content-Length': size
      });
      if (request.method === 'HEAD') { sendHeaders(info.size); response.end(); return; }
      const file = await open(candidate, 'r');
      try {
        const current = await file.stat();
        if (!current.isFile()) return send(404, 'Not found');
        if (current.size <= 256 * 1024) {
          // Keep small-file errors recoverable before sending headers.
          const content = await file.readFile();
          sendHeaders(content.length);
          response.end(content);
        } else {
          const stream = file.createReadStream({end:current.size - 1});
          sendHeaders(current.size);
          await pipeline(stream, response, {end:false});
          if (stream.bytesRead !== current.size) response.destroy();
          else response.end();
        }
      } finally { await file.close(); }
    } catch (error) {
      if (response.headersSent || response.destroyed) { response.destroy(); return; }
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return send(404, 'Not found');
      if (['EACCES', 'EPERM'].includes(error.code)) return send(403, 'Forbidden');
      send(500, 'Unable to read preview file');
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const portIndex = process.argv.indexOf('--port');
  const port = portIndex >= 0 ? Number(process.argv[portIndex + 1]) : readServicePorts(PROJECT_ROOT).portal;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be between 1 and 65535');
  const applications = await loadAppIntegrations(PROJECT_ROOT);
  for (const [id, app] of Object.entries(applications)) if (app.type === 'proxy' && Number(new URL(app.target).port || 80) === port) throw new Error(id + ' 服务端口不能与门户相同');
  const server = createServer({applications});
  server.on('error', error => { console.error(`Preview failed: ${error.message}`); process.exitCode = 1; });
  server.listen(port, '127.0.0.1', () => console.log(`本地预览：http://127.0.0.1:${port}/（仅本机，无 Windows 身份认证）`));
}
