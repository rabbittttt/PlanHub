const endpoint = '/api/planhub/access';

export function createAccessAdmin({ onSaved, onDenied, sessionHeaders = () => ({}) }) {
  const get = name => document.getElementById('access-' + name);
  const dialog = get('admin'), editor = get('editor'), search = get('search');
  const list = get('members'), apps = get('apps'), all = get('all');
  const remove = get('remove'), save = get('save'), reload = get('reload'), error = get('error');
  const role = get('role'), reason = get('role-reason');
  let accountPattern;
  const members = new Map();
  let revision, selected, request, protectedAdmin;
  const originalAdmins = new Set();

  function reset() {
    request?.abort();
    request = revision = selected = null;
    members.clear();
    originalAdmins.clear();
    protectedAdmin = null;
    role.checked = false;
    reason.textContent = '';
    reason.hidden = true;
    search.removeAttribute('aria-invalid');
    list.replaceChildren();
    apps.replaceChildren();
    search.value = get('account').textContent = get('count').textContent = error.textContent = '';
    all.checked = all.indeterminate = false;
    if (dialog.open) dialog.close();
  }

  function filter() {
    const query = search.value.trim().toLowerCase();
    let match;
    for (const [key, member] of members) {
      member.button.hidden = !key.includes(query);
      if (!member.button.hidden && !match) match = member;
    }
    get('empty').hidden = Boolean(match);
    dialog.querySelector('.access-permissions').hidden = !match;
    if (match && selected.button.hidden) select(match);
  }

  function updateCount() {
    const count = selected.apps.size, total = apps.childElementCount;
    get('count').textContent = count + ' / ' + total;
    all.checked = total > 0 && count === total;
    all.indeterminate = count > 0 && count < total;
    all.disabled = !total;
    remove.disabled = selected.admin && !count;
    role.checked = selected.admin;
    const locked = selected.account.toLowerCase() === protectedAdmin;
    const last = selected.admin && !Array.from(members.values()).some(m => m !== selected && m.admin);
    role.disabled = locked || last;
    reason.textContent = locked ? '本机调试管理员' : last ? '至少保留一名管理员' : '';
    reason.hidden = !role.disabled;
  }

  function select(member) {
    selected?.button.setAttribute('aria-pressed', 'false');
    selected = member;
    member.button.setAttribute('aria-pressed', 'true');
    get('account').textContent = member.account;
    for (const box of apps.querySelectorAll('input')) box.checked = member.apps.has(box.value);
    updateCount();
  }

  function add(account, ids, admin) {
    const button = document.createElement('button');
    const member = { account, apps: new Set(ids), admin, button };
    members.set(account.toLowerCase(), member);
    button.textContent = account;
    button.type = 'button';
    button.setAttribute('aria-pressed', 'false');
    const badge = document.createElement('small');
    badge.textContent = '管理员';
    badge.hidden = !admin;
    button.append(badge);
    button.addEventListener('click', () => select(member));
    list.append(button);
    return member;
  }

  function render(data) {
    revision = data.revision;
    accountPattern = data.accountPattern ? new RegExp(data.accountPattern) : null;
    protectedAdmin = data.protectedAdmin?.toLowerCase();
    for (const name of data.admins) originalAdmins.add(name.toLowerCase());
    for (const {account, apps} of data.members) add(account, apps, originalAdmins.has(account.toLowerCase()));
    for (const name of data.admins) if (!members.has(name.toLowerCase())) add(name, [], true);
    for (const app of data.apps) {
      const label = document.createElement('label'), box = document.createElement('input');
      box.type = 'checkbox';
      box.value = app.id;
      label.append(box, app.name);
      apps.append(label);
    }
    select(members.values().next().value);
    filter();
    editor.hidden = false;
    search.focus();
  }

  // Enter selects a search result. Only the explicit add button creates a draft.
  get('form').addEventListener('submit', event => {
    event.preventDefault();
    const match = members.get(search.value.trim().toLowerCase()) ??
      [...members.values()].find(member => !member.button.hidden);
    if (match) {
      select(match);
      match.button.focus();
    }
  });
  get('add').addEventListener('click', () => {
    const account = search.value.trim();
    if (!account || (accountPattern && !accountPattern.test(account))) {
      search.setAttribute('aria-invalid', 'true');
      error.textContent = account ? '账号格式无效，请检查工号或域账号' : '请输入账号';
      search.focus();
      return;
    }
    const member = members.get(account.toLowerCase()) || add(account, [], false);
    search.value = '';
    filter();
    select(member);
    member.button.focus();
  });
  search.addEventListener('input', () => {
    if (search.hasAttribute('aria-invalid')) {
      search.removeAttribute('aria-invalid');
      error.textContent = '';
    }
    filter();
  });
  remove.addEventListener('click', () => {
    if (reload.hidden) error.textContent = '';
    if (selected.admin) {
      selected.apps.clear();
      select(selected);
    } else {
      members.delete(selected.account.toLowerCase());
      selected.button.remove();
      select(members.values().next().value);
    }
    search.value = '';
    filter();
    selected.button.focus();
  });
  role.addEventListener('change', () => {
    if (reload.hidden) error.textContent = '';
    selected.admin = role.checked;
    selected.button.querySelector('small').hidden = !selected.admin;
    updateCount();
  });
  all.addEventListener('change', () => {
    for (const box of apps.querySelectorAll('input')) box.checked = all.checked;
    updateApps();
  });
  function updateApps() {
    if (reload.hidden) error.textContent = '';
    selected.apps = new Set([...apps.querySelectorAll(':checked')].map(box => box.value));
    updateCount();
  }
  apps.addEventListener('change', updateApps);

  async function send(payload) {
    if (request) return;
    const controller = new AbortController();
    request = controller;
    const saving = Boolean(payload);
    editor.inert = true;
    save.disabled = true;
    save.textContent = saving ? '保存中' : '保存';
    get('close').disabled = get('cancel').disabled = saving;
    reload.hidden = true;
    error.textContent = '';
    try {
      const response = await fetch(endpoint, {
        cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        headers: {...sessionHeaders(), ...(saving && {'Content-Type':'application/json'})},
        ...(saving && {method: 'PUT', body: JSON.stringify(payload)})
      });
      if (controller.signal.aborted) return;
      if ([401, 403].includes(response.status)) {
        reset();
        onDenied();
        return;
      }
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) {
        if (response.status === 409) reload.hidden = false;
        throw new Error(data.error || '权限请求失败');
      }
      if (saving) {
        reset();
        onSaved();
      } else {
        editor.inert = false;
        render(data);
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      error.textContent = e instanceof TypeError || e instanceof SyntaxError || e.name === 'TimeoutError'
        ? '无法连接工作台，请重试' : e.message;
      if (!saving) reload.hidden = false;
    } finally {
      if (request === controller) {
        request = null;
        get('loading').hidden = true;
        editor.inert = !reload.hidden;
        save.disabled = !reload.hidden;
        save.textContent = '保存';
        get('close').disabled = get('cancel').disabled = false;
      }
    }
  }

  save.addEventListener('click', () => {
    const grants = [], admins = [];
    for (const member of members.values()) {
      if (member.admin) admins.push(member.account);
      if (member.apps.size) grants.push({account: member.account, apps: [...member.apps]});
      else if (!member.admin && !originalAdmins.has(member.account.toLowerCase())) {
        search.value = '';
        filter();
        select(member);
        member.button.focus();
        error.textContent = '请设置管理员或选择至少一个应用';
        return;
      }
    }
    const changed = admins.length !== originalAdmins.size ||
      admins.some(name => !originalAdmins.has(name.toLowerCase()));
    void send({revision, members: grants, ...(changed && {admins})});
  });

  function open() {
    if (dialog.open) return;
    get('loading').hidden = false;
    editor.hidden = true;
    dialog.showModal();
    void send();
  }
  reload.addEventListener('click', () => { reset(); open(); });
  get('close').addEventListener('click', reset);
  get('cancel').addEventListener('click', reset);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (!get('cancel').disabled) reset();
  });
  return { open, reset };
}
