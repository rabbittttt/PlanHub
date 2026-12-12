const endpoint = '/api/planhub/access';

export function createAccessAdmin({ onSaved, onDenied }) {
  const get = name => document.getElementById('access-' + name);
  const dialog = get('admin'), editor = get('editor'), search = get('search');
  const list = get('members'), apps = get('apps'), all = get('all');
  const remove = get('remove'), save = get('save'), reload = get('reload'), error = get('error');
  const members = new Map();
  let revision, selected, request;

  function reset() {
    request?.abort();
    request = revision = selected = null;
    members.clear();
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
    button.setAttribute('aria-label', account);
    button.setAttribute('aria-pressed', 'false');
    if (admin) {
      const badge = document.createElement('small');
      badge.textContent = '管理员';
      button.append(badge);
    }
    button.addEventListener('click', () => select(member));
    list.append(button);
    return member;
  }

  function render(data) {
    revision = data.revision;
    const admins = new Set(data.admins.map(name => name.toLowerCase()));
    for (const {account, apps} of data.members) add(account, apps, admins.has(account.toLowerCase()));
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

  get('form').addEventListener('submit', event => {
    event.preventDefault();
    const account = search.value.trim();
    if (!account) return;
    const member = members.get(account.toLowerCase()) || add(account, [], false);
    search.value = '';
    filter();
    select(member);
    member.button.focus();
  });
  search.addEventListener('input', filter);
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
        ...(saving && {method: 'PUT', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload)})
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
    const grants = [];
    for (const member of members.values()) {
      if (member.apps.size) grants.push({account: member.account, apps: [...member.apps]});
      else if (!member.admin) {
        search.value = '';
        filter();
        select(member);
        member.button.focus();
        error.textContent = '请选择至少一个应用，或撤销该账号的权限';
        return;
      }
    }
    void send({revision, members: grants});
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
