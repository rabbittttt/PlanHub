import path from 'node:path';
import {createHmac,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdir, open, rename, unlink} from 'node:fs/promises';
import {ACCOUNT_PATTERN, compileAppAccess, isAccount} from './app-access.mjs';

const MAX_BYTES = 1024 * 1024;

// The proxy strips incoming X-Config-* headers before adding these trusted values.
export function vehicleHeaders(access, secret) {
  return ({portalActor}) => ({
    'x-config-proxy-key':secret,
    'x-config-user':portalActor,
    'x-config-admin':access?.canManage(portalActor) ? '1' : '0'
  });
}

// The existing proxy strips client-supplied X-PlanHub-* headers. Send the
// forecast-specific credential only for authenticated administrators.
export function forecastHeaders(access, secret) {
  return ({portalActor}) => {
    if(!portalActor)return {};
    const headers={};
    // Browser storage must survive a HIMA session change, but not an account
    // switch. No employee name or session key goes into the page. The local
    // debug launcher has a single user and a new secret on every start.
    if(portalActor!=='local-debug'){
      headers['x-planhub-forecast-storage']=createHmac('sha256',secret)
        .update('forecast/browser-storage/v1:').update(portalActor.toLowerCase()).digest('hex');
    }
    if(access?.canManage?.(portalActor)){
      headers['x-planhub-forecast-key']=secret;
      headers['x-planhub-forecast-admin']=portalActor;
    }
    return headers;
  };
}

// One portal owns the runtime. Replace the file first, then publish the new policy.
async function persist(filename, members, actor, admins) {
  await mkdir(path.dirname(filename), {recursive:true, mode:0o700});
  const temp = filename + '.' + randomUUID() + '.tmp';
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify({
        schemaVersion:admins ? 2 : 1, updatedBy:actor, updatedAt:new Date().toISOString(), members, admins
      }) + '\n');
      await file.sync();
    } finally { await file.close(); }
    await rename(temp, filename);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

function rulesFromMembers(members, allowedIds) {
  if (!Array.isArray(members)) throw new Error('Invalid members');
  const seen = new Set();
  return members.map(row => {
    if (!row || !isAccount(row.account) || Object.keys(row).length !== 2 ||
        !Array.isArray(row.apps) || !row.apps.length || new Set(row.apps).size !== row.apps.length ||
        seen.has(row.account.toLowerCase()) || (allowedIds && row.apps.some(id => !allowedIds.has(id)))) {
      throw new Error('Invalid account or application');
    }
    seen.add(row.account.toLowerCase());
    return {accounts:[row.account], apps:row.apps};
  });
}

function validAdmins(accounts) {
  return Array.isArray(accounts) && accounts.length > 0 && accounts.every(isAccount) &&
    new Set(accounts.map(name => name.toLowerCase())).size === accounts.length;
}

function readSaved(filename) {
  let text;
  try { text = readFileSync(filename, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const saved = JSON.parse(text);
  if (!Array.isArray(saved?.members) ||
      !(saved.schemaVersion === 1 && !Object.hasOwn(saved,'admins') ||
        saved.schemaVersion === 2 && validAdmins(saved.admins))) {
    throw new Error('Invalid PlanHub permissions file: ' + filename);
  }
  return saved;
}

async function readUpdate(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({destroyOnReturn:false})) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) return null;
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks)));
}

export function createAccessManager(config, bindings, payload, database, {development = false} = {}) {
  const filename = path.join(database, 'planhub', development ? 'access.local.json' : 'access.json');
  const saved = readSaved(filename);
  // Only the native launcher's separate loopback listener can supply this actor.
  const direct = config.preview?.mode === 'direct';
  const debug = 'local-debug';
  const withLocalAdmin = admins => direct ? [...admins.filter(a => a.toLowerCase() !== debug), debug] : admins;
  if (!direct && saved === null && !config.accessAdmins?.length) {
    return compileAppAccess(config, bindings);
  }
  const registry = JSON.parse(readFileSync(path.join(payload, 'config/apps.json'), 'utf8').replace(/^\uFEFF/, ''));
  const apps = registry.groups.flatMap(group => group.apps)
    .filter(app => app.enabled && app.id !== 'planhub' && Object.hasOwn(bindings, app.id))
    .map(({id,name}) => ({id,name}));
  apps.unshift({id:'home', name:'工作台首页'});
  const allowedIds = new Set(apps.map(app => app.id));
  // Existing installations keep their bootstrap list until the first role edit.
  // Never union removed administrators back into the policy on restart.
  let savedAdmins = saved?.admins;
  const bootstrap = [...new Map((config.accessAdmins ?? []).map(name => [name.toLowerCase(),name])).values()];
  const compile = (members, admins) => compileAppAccess({
    ...config, accessAdmins:withLocalAdmin(admins ?? bootstrap), appAccess:rulesFromMembers(members, allowedIds)
  }, bindings);
  // Validate stored rows before filtering retired applications. Only new edits
  // require every application to be in this particular release.
  const seed = direct && !Object.hasOwn(config, 'appAccess') && !bootstrap.length
    ? {...config, appAccess:[{accounts:[debug], apps:[...allowedIds]}]} : config;
  const initial = compileAppAccess(saved === null ? {...seed, accessAdmins:withLocalAdmin(bootstrap)} : {...config, accessAdmins:savedAdmins ?? bootstrap, appAccess:rulesFromMembers(saved.members)});
  const active = initial.members().map(({account, apps}) => ({
    account, apps:apps.filter(id => allowedIds.has(id))
  })).filter(member => member.apps.length);
  let policy = compile(active, savedAdmins);
  if (development && !policy.canManage('local-debug')) throw new Error('开发权限文件缺少本机管理员');
  let revision = randomUUID();
  let saving = false;

  async function manage(request, response) {
    const actor = request.portalActor;
    const send = (status, data) => {
      request.resume();
      response.writeHead(status, {'Content-Type':'application/json; charset=utf-8',
        'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff'});
      response.end(JSON.stringify(data));
    };
    const listing = () => send(200, {revision, apps, accountPattern:ACCOUNT_PATTERN.source, admins:withLocalAdmin(savedAdmins ?? bootstrap), members:policy.members(),
      ...((development || direct) && {protectedAdmin:direct ? debug : actor})});
    if (!policy.canManage(actor)) return send(403, {error:'无权管理应用权限'});
    // The development listener validates both the loopback peer and Host before routing.
    const origin = development ? 'http://' + request.headers.host.toLowerCase() : config.publicOrigin;
    const site = request.headers['sec-fetch-site'];
    const checkOrigin = request.method === 'PUT' || request.headers.origin !== undefined;
    if ((checkOrigin && request.headers.origin !== origin) || (site && site !== 'same-origin')) {
      return send(403, {error:'请求来源不符'});
    }
    if (request.method === 'GET') return listing();
    if (request.method !== 'PUT') return send(405, {error:'请求方式不支持'});
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
      return send(415, {error:'请使用 JSON 格式提交'});
    }
    if (Number(request.headers['content-length']) > MAX_BYTES) return send(413, {error:'名单过大'});
    let update, next, nextAdmins;
    try {
      update = await readUpdate(request);
      if (!policy.canManage(actor)) return send(403, {error:'无权管理应用权限'});
      if (!update || typeof update.revision !== 'string' ||
          Object.keys(update).some(key => !['revision','members','admins'].includes(key))) {
        return send(400, {error:'提交的权限清单格式有误'});
      }
      nextAdmins = Object.hasOwn(update,'admins') ? update.admins : savedAdmins;
      if (nextAdmins !== undefined && !validAdmins(nextAdmins)) {
        return send(400, {error:'至少保留一名管理员，账号格式须有效且不能重复'});
      }
      if (direct && Object.hasOwn(update,'admins')) {
        nextAdmins = nextAdmins.filter(a => a.toLowerCase() !== debug);
        if (!nextAdmins.length) return send(400, {error:'请至少保留一名真实账号管理员'});
      }
      next = compile(update.members, nextAdmins);
      if (development && !next.canManage(actor)) return send(400, {error:'不能移除本机调试管理员'});
    } catch {
      return send(400, {error:'请检查账号格式、重复账号和所选应用'});
    }
    if (saving || update.revision !== revision) {
      return send(409, {error:'权限清单已变化，请重新载入后再保存'});
    }
    saving = true;
    try {
      await persist(filename, next.members(), actor, nextAdmins);
      savedAdmins = nextAdmins;
      policy = next;
      revision = randomUUID();
    } catch {
      return send(500, {error:'保存失败，请检查工作台授权目录的写入权限'});
    } finally { saving = false; }
    return policy.canManage(actor) ? listing() : send(200, {saved:true});
  }

  return {
    allows:(actor,id) => policy.allows(actor,id),
    canManage:actor => policy.canManage(actor),
    registry:(actor,raw) => policy.registry(actor,raw),
    manage
  };
}
