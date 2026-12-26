const previewCount = 3;
// Match SOP's categoryOf for frozen reports that predate explicit categories.
const legacyRiskTypes = new Set([
  'plan_change_large', 'demand_plan_deviation', 'forecast_bias_large',
  'supply_actual_shortfall', 'supply_gap', 'balance_mismatch'
]);
function isBusinessRisk(issue) {
  if (!issue || typeof issue !== 'object' || !(issue.category || issue.type)) {
    throw new Error('Unclassified reconciliation issue');
  }
  return issue.category ? issue.category === 'risk' : legacyRiskTypes.has(issue.type);
}

const severityLabels = { error: '异常', warning: '警告' };

// Only join consecutive calendar months, including across December and January.
function monthRanges(months) {
  const number = month => Number(month.slice(0, 4)) * 12 + Number(month.slice(5));
  const ranges = [];
  for (const month of [...new Set(months)].sort()) {
    const last = ranges.at(-1);
    if (last && number(month) === number(last.end) + 1) last.end = month;
    else ranges.push({start:month, end:month});
  }
  return ranges.map(({start, end}) => start === end ? start : start + ' 至 ' + end);
}

function renderBatch(batch, week, months) {
  const date = document.createElement('time');
  date.dateTime = week;
  date.textContent = week + ' 周报';
  batch.replaceChildren(date);
  if (!months.length) return;
  const periods = document.createElement('span');
  periods.append('对账月份 ');
  for (const range of monthRanges(months)) {
    const value = document.createElement('span');
    value.textContent = range;
    if (periods.childElementCount) periods.append('、', document.createElement('wbr'));
    periods.append(value);
  }
  batch.append(periods);
}

// Older home reports carry the brand in the model label or the weekly title.
function classify(issue, group) {
  const weekly = issue.type === 'sop_weekly_missing';
  const model = group?.model?.trim() || '';
  const brand = issue.brand || group?.brand || (weekly
    ? issue.title.match(/^(.+?)\s*·\s*SOP计划$/)?.[1]
    : model.match(/^(\S+界)\s+/)?.[1]);
  return {
    brand: brand || '未标明品牌',
    type: issue.type || issue.title,
    label: issue.type_label || (weekly ? '本周计划未维护' : issue.title),
    context: [model, group?.period].filter(Boolean).join(' · ')
  };
}

export function createReconciliationPanel(panel, sop, onDenied) {
  const find = selector => panel.querySelector(selector);
  const status = find('[role="status"]');
  const batch = find('.reconciliation-batch');
  const link = find('.reconciliation-link');
  const list = find('ul');
  const filters = find('.risk-filters');
  const [brand, type] = filters.querySelectorAll('select');
  const count = filters.querySelector('span');
  const toggle = find('[aria-expanded]');
  const retry = find('.reconciliation-retry');
  let request, rows = [], expanded = false, loadedAccount = null;
  let loadingAccount = null, lastRead = '', nextRefresh;

  const interval = 15000;
  let delay = interval;

  function schedule() {
    clearTimeout(nextRefresh);
    nextRefresh = setTimeout(() => {
      if (!document.hidden && panel.isConnected && !panel.closest('[hidden]')) void refresh();
    }, delay);
  }

  function setStatus(text, tone = 'neutral') {
    if (status.textContent !== text) status.textContent = text;
    if (text) status.dataset.tone = tone;
    else delete status.dataset.tone;
    status.classList.toggle('has-issues', tone === 'warn');
  }

  function options(select, label, choices) {
    select.hidden = choices.size < 2;
    if (select.hidden) {
      if (select.options.length) select.replaceChildren();
      return;
    }
    const entries = [['', label], ...choices];
    if (select.options.length === entries.length && entries.every(([value, text], i) =>
      select.options[i].value === value && select.options[i].text === text)) return;
    const previous = select.value;
    select.replaceChildren(...entries.map(([value, text]) => new Option(text, value)));
    select.value = choices.has(previous) ? previous : '';
  }

  function renderRows() {
    const brands = new Map(rows.map(row => [row.brand, row.brand]));
    options(brand, '全部品牌', brands);
    const selected = rows.filter(row => !brand.value || row.brand === brand.value);
    const types = new Map(selected.map(row => [row.type, row.label]));
    options(type, '全部异常类型', types);
    const visible = selected.filter(row => !type.value || row.type === type.value);
    filters.hidden = brands.size < 2 && types.size < 2;
    count.textContent = brand.value || type.value ? '匹配 ' + visible.length + ' 项' : '';
    if (visible.length <= previewCount) expanded = false;
    const items = document.createDocumentFragment();
    for (const row of expanded ? visible : visible.slice(0, previewCount)) {
      const item = document.createElement('li');
      if (row.severity) item.dataset.severity = row.severity;
      const titleRow = document.createElement('div');
      titleRow.className = 'issue-title-row';
      const title = document.createElement('strong');
      title.textContent = row.label;
      if (row.brand !== '未标明品牌') {
        const mark = document.createElement('span');
        mark.className = 'issue-brand';
        mark.textContent = row.brand;
        titleRow.append(mark);
      }
      titleRow.append(title);
      if (severityLabels[row.severity]) {
        const badge = document.createElement('span');
        badge.className = `issue-badge issue-badge--${row.severity}`;
        badge.textContent = severityLabels[row.severity];
        titleRow.append(badge);
      }
      item.append(titleRow);
      if (row.context) {
        const context = document.createElement('span');
        context.className = 'issue-context';
        context.textContent = row.context.startsWith(row.brand + ' ')
          ? row.context.slice(row.brand.length + 1) : row.context;
        item.append(context);
      }
      const detail = document.createElement('p');
      detail.textContent = row.detail;
      item.append(detail);
      items.append(item);
    }
    list.replaceChildren(items);
    list.hidden = !rows.length;
    toggle.hidden = visible.length <= previewCount;
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? '收起' : `展开其余 ${Math.max(0, visible.length - previewCount)} 项`;
  }

  function clearDisplay() {
    rows = [];
    expanded = false;
    loadedAccount = null;
    lastRead = '';
    renderRows();
    setStatus('');
    batch.textContent = '';
    if (link) link.hidden = true;
    retry.hidden = true;
  }

  function hide() {
    delay = interval;
    clearTimeout(nextRefresh);
    request?.abort();
    request = null;
    clearDisplay();
  }

  async function refresh() {
    clearTimeout(nextRefresh);
    const identity = window.planHubFrameAccount.current;
    const accountKey = identity ? JSON.stringify(identity) : null;
    if (request && accountKey === loadingAccount) return;
    request?.abort();
    request = null;
    if (sop?.status !== 'ready') {
      clearDisplay();
      setStatus('SOP管理暂不可用', 'neutral');
      return;
    }
    if (!identity) {
      clearDisplay();
      setStatus('等待门户账号', 'neutral');
      return;
    }
    const accountChanged = accountKey !== loadedAccount;
    if (accountChanged) {
      clearDisplay();
      setStatus('正在读取核对结果…', 'neutral');
    } else {
      retry.hidden = true;
    }
    const controller = new AbortController();
    request = controller;
    loadingAccount = accountKey;
    let poll = true;
    try {
      const options = {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'Sop-Frame-Identity': encodeURIComponent(JSON.stringify(identity)) }
      };
      const response = await fetch(sop.url + 'api/reconcile/weekly/latest?home=1', options);
      if (request !== controller) return;
      if (response.status === 401 || response.status === 403) {
        poll = false;
        clearDisplay();
        setStatus('暂无访问权限', 'neutral');
        retry.hidden = false;
        onDenied?.(sop);
        return;
      }
      if (!response.ok) throw new Error('Reconciliation unavailable');
      const report = await response.json();
      if (request !== controller) return;
      if (report === null) {
        delay = interval;
        clearDisplay();
        loadedAccount = accountKey;
        setStatus('暂无对账周报', 'neutral');
        return;
      }
      const { week_of: week, months, result } = report;
      if (typeof week !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(week) ||
          !Array.isArray(months) || !months.every(month => typeof month === 'string' && /^\d{4}-\d{2}$/.test(month)) ||
          !Array.isArray(result?.issues) || !Array.isArray(result.groups)) throw new Error('Invalid weekly reconciliation');
      const groups = new Map(result.groups.map(group => [group.key, group]));
      rows = result.issues.filter(isBusinessRisk).map(issue => {
        if (typeof issue.title !== 'string' || !issue.title.trim() || typeof issue.detail !== 'string') {
          throw new Error('Invalid reconciliation issue');
        }
        const group = groups.get(issue.group_key);
        const severity = issue.severity === 'error' || issue.severity === 'warning' ? issue.severity : '';
        return {
          ...classify(issue, group),
          detail: issue.detail,
          severity
        };
      });
      if (accountChanged) expanded = false;
      loadedAccount = accountKey;
      lastRead = new Date().toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
      });
      renderBatch(batch, week, months);
      renderRows();
      if (rows.length) setStatus(`${rows.length} 项业务风险`, 'warn');
      else if (months.length) setStatus('本期暂无业务风险', 'ok');
      else setStatus('本期暂无对账月份', 'neutral');
      if (link) {
        link.href = `#/app/${sop.id}`;
        link.textContent = `前往 ${sop.name}`;
        link.hidden = rows.length === 0;
      }
      retry.hidden = true;
      delay = interval;
    } catch {
      if (request !== controller) return;
      delay = Math.min(delay * 2, 120000);
      if (accountChanged) clearDisplay();
      setStatus(lastRead ? `更新失败，显示 ${lastRead} 读取的结果` : '暂时无法读取核对结果', 'error');
      retry.hidden = false;
    } finally {
      if (request === controller) {
        request = null;
        loadingAccount = null;
        if (poll) schedule();
      }
    }
  }

  filters.addEventListener('change', () => { expanded = false; renderRows(); });
  toggle.addEventListener('click', () => { expanded = !expanded; renderRows(); });
  retry.addEventListener('click', refresh);
  return { refresh, hide };
}
