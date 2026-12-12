import {createHmac} from 'node:crypto';

export function isAccount(value) {
  return typeof value === 'string' && value.length <= 100 &&
    /^([A-Za-z0-9][A-Za-z0-9_.-]*|[A-Za-z0-9_.-]+\\[A-Za-z0-9_.-]+|[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+)$/.test(value);
}

// An absent policy preserves older installations. An explicit empty list denies every app.
export function compileAppAccess(config, bindings) {
  if (!Object.hasOwn(config, 'appAccess')) return null;
  if (!Array.isArray(config.appAccess)) throw new Error('appAccess must be an array.');
  const byAccount = new Map();
  for (const [index, rule] of config.appAccess.entries()) {
    if (!rule || !Array.isArray(rule.accounts) || !rule.accounts.length ||
        !rule.accounts.every(isAccount) || !Array.isArray(rule.apps) || !rule.apps.length ||
        Object.keys(rule).some(key => key !== 'accounts' && key !== 'apps')) {
      throw new Error('Invalid accounts or apps in appAccess[' + index + '].');
    }
    for (const id of rule.apps) {
      if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id) ||
          id === 'planhub' || id === 'home' || (bindings && !Object.hasOwn(bindings, id))) {
        throw new Error('Invalid or unpublished app in appAccess[' + index + '].');
      }
    }
    for (const account of rule.accounts) {
      const key = account.toLowerCase();
      const ids = byAccount.get(key) ?? new Set();
      for (const id of rule.apps) ids.add(id);
      byAccount.set(key, ids);
    }
  }

  const allows = (actor, id) => byAccount.get(actor?.toLowerCase())?.has(id) ?? false;
  function registry(actor, {platform, groups}) {
    const visible = groups.map(group => ({
      ...group, apps: group.apps.filter(app => app.enabled && allows(actor, app.id))
    })).filter(group => group.apps.length);
    const hasDefault = visible.some(group => group.apps.some(app =>
      app.id === platform.defaultApp && app.status === 'ready'));
    const defaultApp = hasDefault ? platform.defaultApp : 'home';
    // Only an opaque change marker goes to the browser. Never accept it as a credential.
    const accessScope = createHmac('sha256', config.proxySecret)
      .update('planhub-access-v1:').update(JSON.stringify([actor.toLowerCase(), defaultApp, visible])).digest('hex');
    return {platform: {...platform, defaultApp, accessScope}, groups: visible};
  }

  return {allows, registry};
}
