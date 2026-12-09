const previewCount = 3;

export function createReconciliationPanel(panel, sop) {
  const find = selector => panel.querySelector(selector);
  const status = find('[role="status"]');
  const batch = find('.reconciliation-batch');
  const list = find('ul');
  const toggle = find('[aria-expanded]');
  const retry = find('.reconciliation-retry');
  let request, rows = [], expanded = false;

  function renderRows() {
    const items = document.createDocumentFragment();
    for (const row of expanded ? rows : rows.slice(0, previewCount)) {
      const item = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = row.title;
      item.append(title);
      if (row.context) {
        const context = document.createElement('span');
        context.className = 'issue-context';
        context.textContent = row.context;
        item.append(context);
      }
      const detail = document.createElement('p');
      detail.textContent = row.detail;
      item.append(detail);
      items.append(item);
    }
    list.replaceChildren(items);
    list.hidden = !rows.length;
    toggle.hidden = rows.length <= previewCount;
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? '收起' : `展开其余 ${Math.max(0, rows.length - previewCount)} 项`;
  }

  function hide() {
    request?.abort();
    request = null;
    rows = [];
    expanded = false;
    renderRows();
    status.textContent = '';
    batch.textContent = '';
    status.classList.remove('has-issues');
    retry.hidden = true;
  }

  async function refresh() {
    hide();
    if (sop?.status !== 'ready') {
      status.textContent = 'SOP管理暂不可用';
      return;
    }
    const identity = window.planHubFrameAccount.current;
    if (!identity) {
      status.textContent = '等待门户账号';
      return;
    }
    const controller = new AbortController();
    request = controller;
    status.textContent = '正在读取核对结果…';
    try {
      const options = {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'Sop-Frame-Identity': encodeURIComponent(JSON.stringify(identity)) }
      };
      const url = sop.url + 'api/reconcile';
      async function read(path) {
        const response = await fetch(path, options);
        if (!response.ok) throw new Error('Reconciliation unavailable');
        return response.json();
      }
      const {rounds} = await read(url);
      if (request !== controller) return;
      if (!Array.isArray(rounds)) throw new Error('Invalid reconciliation index');
      if (!rounds.length) {
        status.textContent = '暂无对账批次';
        return;
      }
      const round = rounds[0];
      if (typeof round.id !== 'string' || !/^[\w-]+$/.test(round.id) || typeof round.name !== 'string' || !round.name.trim()) {
        throw new Error('Invalid reconciliation round');
      }
      batch.textContent = '最新批次 · ' + round.name;
      const {result} = await read(url + '/' + encodeURIComponent(round.id));
      if (request !== controller) return;
      if (!Array.isArray(result?.issues) || !Array.isArray(result.groups)) throw new Error('Invalid reconciliation result');
      const groups = new Map(result.groups.map(group => [group.key, group]));
      rows = result.issues.map(issue => {
        if (typeof issue.title !== 'string' || !issue.title.trim() || typeof issue.detail !== 'string') {
          throw new Error('Invalid reconciliation issue');
        }
        const group = groups.get(issue.group_key);
        return {title: issue.title, detail: issue.detail, context: group ? [group.model, group.period].filter(Boolean).join(' · ') : ''};
      });
      renderRows();
      status.classList.toggle('has-issues', rows.length > 0);
      status.textContent = rows.length ? `${rows.length} 项异常` : '本批次暂无异常';
    } catch {
      if (request !== controller) return;
      status.textContent = '暂时无法读取核对结果';
      retry.hidden = false;
    }
  }

  toggle.addEventListener('click', () => { expanded = !expanded; renderRows(); });
  retry.addEventListener('click', refresh);
  return {refresh, hide};
}
