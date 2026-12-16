// Listen before deferred portal modules and retain the account across app navigation.
window.planHubFrameAccount = (() => {
  let identity = null;
  let configured = false, viewOnly = false;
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
    const account = viewOnly ? raw.split('\\').at(-1).split('@')[0].toLowerCase() : raw;
    const roleCode = viewOnly ? 'member' : Number.isSafeInteger(data.roleCode) ? String(data.roleCode) : text(data.roleCode);
    const roleName = viewOnly ? '成员' : text(data.roleName);
    const valid = [account, roleCode, roleName].every(field => field && field.length <= 100 && !/[\x00-\x1f\x7f]/.test(field));
    const value = valid && (!viewOnly || (/^[a-z0-9][a-z0-9_.-]*$/i.test(account) && account !== 'local-debug'))
      ? {account, roleCode, roleName} : null;
    reported = value;
    identity = match(value);
    window.dispatchEvent(new Event('planhub-account-change'));
  }
  window.addEventListener('message', event => {
    if (window.parent === window || event.source !== window.parent ||
        !/^https?:\/\//.test(event.origin) ||
        (configured && event.origin !== location.origin && event.origin !== extraOrigin)) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || !Object.hasOwn(data, 'account')) return;
    if (!configured) pending = {origin:event.origin, value:data};
    else update(data);
  });
  return {
    configure(origin, verified, displayOnly = false) {
      verifiedAccount = verified || null;
      // Direct navigation has no parent to send the employee to the child apps.
      if (window.parent === window && verifiedAccount) {
        reported = {account: verifiedAccount, roleCode: 'member', roleName: '成员'};
      }
      identity = match(reported);
      if (configured) return;
      configured = true;
      viewOnly = displayOnly;
      extraOrigin = origin;
      if (!extraOrigin && window.parent !== window) {
        const parentUrl = location.ancestorOrigins?.[0] || document.referrer;
        if (parentUrl) {
          try { extraOrigin = new URL(parentUrl).origin; } catch { /* No usable parent origin. */ }
        }
      }
      if (pending && (pending.origin === location.origin || pending.origin === extraOrigin)) update(pending.value);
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
