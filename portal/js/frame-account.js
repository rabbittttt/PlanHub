// Listen before deferred portal modules and retain the account across app navigation.
window.planHubFrameAccount = (() => {
  let identity = null;
  let configured = false;
  let delegated = false;
  let extraOrigin = null;
  let pending = null;
  let verifiedAccount = null, reported = null;
  function match(value) {
    if (!verifiedAccount || !value) return value;
    const employee = value.account.split('\\').at(-1).split('@')[0];
    return employee.toLowerCase() === verifiedAccount.toLowerCase()
      ? {...value, account:verifiedAccount} : null;
  }
  function update(data) {
    const text = value => typeof value === 'string' ? value.trim() : '';
    const raw = text(data.account);
    const account = delegated ? raw.split('\\').at(-1).split('@')[0].toLowerCase() : raw;
    // A verified session only needs the parent's account for comparison.
    // Parent role fields never grant privileges in this mode.
    const roleCode = verifiedAccount ? 'member' : Number.isSafeInteger(data.roleCode) ? String(data.roleCode) : text(data.roleCode);
    const roleName = verifiedAccount ? '成员' : text(data.roleName);
    const valid = [account, roleCode, roleName].every(field => field && field.length <= 100 && !/[\x00-\x1f\x7f]/.test(field));
    const employee = /^[a-z0-9][a-z0-9_.-]{0,99}$/.test(account) && account !== 'local-debug';
    reported = valid && (!delegated || employee) ? {account, roleCode, roleName} : null;
    identity = match(reported);
    window.dispatchEvent(new Event('planhub-account-change'));
  }
  function accepts(origin) {
    // In the opted-in preview the embedding window supplies the three fields.
    // Other modes retain their configured or inferred origin routing.
    return delegated || (/^https?:\/\//.test(origin) && (origin === extraOrigin || origin === location.origin));
  }
  window.addEventListener('message', event => {
    if (window.parent === window || event.source !== window.parent ||
        (configured && !accepts(event.origin))) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || !Object.hasOwn(data, 'account')) return;
    if (!configured) pending = {origin:event.origin, value:data};
    else update(data);
  });
  return {
    configure(origin, verified, fromHima = false) {
      if (fromHima && window.parent === window) throw new Error('HIMA 仅用于内嵌页面');
      verifiedAccount = verified || null;
      // Direct navigation has no parent to send the employee to the child apps.
      if (window.parent === window && verifiedAccount) {
        reported = {account: verifiedAccount, roleCode: 'member', roleName: '成员'};
      }
      identity = match(reported);
      if (configured) return;
      configured = true;
      delegated = fromHima;
      extraOrigin = origin;
      if (!delegated && !extraOrigin && window.parent !== window) {
        const parentUrl = location.ancestorOrigins?.[0] || document.referrer;
        if (parentUrl) {
          try { extraOrigin = new URL(parentUrl).origin; } catch { /* No usable parent origin. */ }
        }
      }
      if (pending && accepts(pending.origin)) update(pending.value);
      pending = null;
    },
    useLocalPreview() {
      if (window.parent === window) update({account:'local-debug', roleCode:'debug', roleName:'本地调试'});
    },
    get reportedAccount() { return reported?.account ?? null; },
    get current() { return identity && {...identity}; },
    send(frame) {
      frame.postMessage(identity || {account:'', roleCode:'', roleName:''}, location.origin);
    }
  };
})();
