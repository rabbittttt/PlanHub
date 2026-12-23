import {createHmac} from 'node:crypto';

export const ACCOUNT_PATTERN = /^([A-Za-z0-9][A-Za-z0-9_.-]*|[A-Za-z0-9_.-]+\\[A-Za-z0-9_.-]+|[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+)$/;
export function isAccount(value) {
  return typeof value === 'string' && value.length <= 100 && ACCOUNT_PATTERN.test(value);
}

// An absent policy preserves older installations. An explicit empty list denies every app.
export function compileAppAccess(config, bindings) {
  const {accessAdmins = [], appAccess = []} = config;
  if (!Array.isArray(accessAdmins) || !accessAdmins.every(isAccount)) throw new Error('Invalid accessAdmins.');
  const admins = new Set(accessAdmins.map(name => name.toLowerCase()));
  if (!Object.hasOwn(config, 'appAccess') && !admins.size) return null;
  if (!Array.isArray(appAccess)) throw new Error('appAccess must be an array.');
  const byAccount = new Map();
  for (const [index, rule] of appAccess.entries()) {
    if (!rule || !Array.isArray(rule.accounts) || !rule.accounts.length ||
        !rule.accounts.every(isAccount) || !Array.isArray(rule.apps) || !rule.apps.length ||
        Object.keys(rule).some(key => key !== 'accounts' && key !== 'apps')) {
      throw new Error('Invalid accounts or apps in appAccess[' + index + '].');
    }
    for (const id of rule.apps) {
      if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id) ||
          id === 'planhub' || (id !== 'home' && bindings && !Object.hasOwn(bindings, id))) {
        throw new Error('Invalid or unpublished app in appAccess[' + index + '].');
      }
    }
    for (const account of rule.accounts) {
      const key = account.toLowerCase();
      const member = byAccount.get(key) ?? {account, apps:new Set()};
      for (const id of rule.apps) member.apps.add(id);
      byAccount.set(key, member);
    }
  }

  const allows = (actor, id) => byAccount.get(actor?.toLowerCase())?.apps.has(id) ?? false;
  const canManage = actor => admins.has(actor?.toLowerCase());
  const members = () => Array.from(byAccount.values(), ({account, apps}) => ({account, apps:[...apps]}));
  function registry(actor, {platform, groups}) {
    const visible = groups.map(group => ({
      ...group, apps: group.apps.filter(app => app.enabled && allows(actor, app.id))
    })).filter(group => group.apps.length);
    const hasDefault = visible.some(group => group.apps.some(app =>
      app.id === platform.defaultApp && app.status === 'ready'));
    // Home is a portal view, never a proxy binding or an application in groups.
    const canAccessHome = allows(actor, 'home');
    const defaultApp = hasDefault ? platform.defaultApp : canAccessHome ? 'home' : null;
    // Only an opaque change marker goes to the browser. Never accept it as a credential.
    const canManageAccess = canManage(actor);
    const accessScope = createHmac('sha256', config.proxySecret)
      .update('planhub-access-v1:').update(JSON.stringify([actor.toLowerCase(), canManageAccess, canAccessHome, defaultApp, visible])).digest('hex');
    return {platform: {...platform, defaultApp, accessScope, canManageAccess, canAccessHome}, groups: visible};
  }

  return {allows, registry, canManage, members};
}
