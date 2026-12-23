// The order dashboard owns both feeds. Dates are business dates, independent of the browser timezone.
const DAY = 86400000;
const dateKey = date => date.toISOString().slice(0, 10);
function today() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const value = name => parts.find(part => part.type === name).value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function weekOf(monday) {
  const thursday = new Date(monday.getTime() + 3 * DAY);
  const year = thursday.getUTCFullYear();
  const number = Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * DAY)) + 1;
  return { year, number };
}

function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}

function closeIcon() {
  const host = document.createElement('span');
  host.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
  return host.firstElementChild;
}

export function createOrderCalendar(panel, orderApp, onDenied) {
  const find = selector => panel.querySelector(selector);
  const body = find('tbody'), detail = find('.calendar-detail');
  const status = find('.calendar-status'), retry = find('.calendar-retry');
  const currentMonthButton = find('[data-month-step="0"]');
  let month = new Date(today().slice(0, 7) + '-01T00:00:00Z');
  let selected = null, days = new Map(), request, pendingFrame;
  let pending = 0, errors = [], accountKey, monthHasNotes = false;

  function closeDetails({ restoreFocus = false } = {}) {
    if (!selected) return;
    const previous = selected;
    selected = null;
    renderDetails();
    if (restoreFocus) body.querySelector(`[data-date="${previous}"] button`)?.focus({ preventScroll: true });
  }

  function indexDays(manual, subjects) {
    const days = new Map(), names = new Map(), seenStages = new Set();
    function add(entry, source, kind) {
      if (!entry || typeof entry.text !== 'string' || !entry.text.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) return;
      if (!days.has(entry.date)) days.set(entry.date, []);
      days.get(entry.date).push({ text: entry.text, source, kind });
    }
    for (const subject of subjects) {
      if (!subject) continue;
      names.set(subject.id, subject.name);
      for (const entry of Array.isArray(subject.stage_annotations) ? subject.stage_annotations : []) {
        if (!entry) continue;
        const key = JSON.stringify([entry.date, entry.text]);
        if (seenStages.has(key)) continue;
        seenStages.add(key);
        add(entry, '阶段事件', 'stage');
      }
    }
    for (const entry of manual) {
      if (entry) add(entry, entry.subject === '*' ? '全部范围' : names.get(entry.subject) || entry.subject, 'note');
    }

    return days;
  }

  function render() {
    monthHasNotes = false;
    const focused = body.contains(document.activeElement) ? document.activeElement.closest('td')?.dataset.date : null;
    const first = month.getTime(), next = new Date(first);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const currentDay = today();
    if (currentMonthButton) {
      const isCurrent = dateKey(month).slice(0, 7) === currentDay.slice(0, 7);
      currentMonthButton.disabled = isCurrent;
      currentMonthButton.textContent = isCurrent ? '本月' : '回到本月';
    }
    find('.calendar-month').textContent = `${month.getUTCFullYear()}年${month.getUTCMonth() + 1}月`;
    const rows = document.createDocumentFragment();
    for (let start = first - ((month.getUTCDay() + 6) % 7) * DAY; start < next; start += 7 * DAY) {
      const row = node('tr'), week = weekOf(new Date(start));
      const header = node('th', 'W' + String(week.number).padStart(2, '0'));
      header.scope = 'row';
      header.setAttribute('aria-label', `${week.year}年第${week.number}周`);
      row.append(header);
      for (let offset = 0; offset < 7; offset++) {
        const date = new Date(start + offset * DAY), key = dateKey(date);
        const cell = node('td'), entries = days.get(key) || [];
        cell.dataset.date = key;
        if (date < first || date >= next) cell.classList.add('adjacent-day');
        else if (entries.length) monthHasNotes = true;
        if (offset >= 5) cell.classList.add('weekend-day');
        const tile = node(entries.length ? 'button' : 'div', undefined, 'calendar-day');
        const day = node('time', String(date.getUTCDate()));
        day.dateTime = key;
        if (key === currentDay) day.setAttribute('aria-current', 'date');
        tile.append(day);
        if (entries.length) {
          tile.type = 'button';
          tile.setAttribute('aria-label', `${key}，${entries.length}条标注`);
          tile.setAttribute('aria-expanded', String(selected === key));
          tile.setAttribute('aria-controls', detail.id);
          for (const entry of entries.slice(0, 2)) {
            const snippetClass = entry.kind === 'stage' ? 'calendar-snippet calendar-snippet--stage' : 'calendar-snippet';
            tile.append(node('span', entry.text, snippetClass));
          }
          if (entries.length > 2) tile.append(node('span', '+' + (entries.length - 2), 'calendar-more'));
          tile.append(node('span', `${entries.length}条`, 'calendar-count'));
          tile.addEventListener('click', event => {
            selected = selected === key ? null : key;
            renderDetails();
            if (selected) {
              detail.scrollIntoView({ block: 'nearest' });
              if (event.detail === 0) detail.querySelector('button').focus();
            }
          });
        }
        cell.append(tile);
        row.append(cell);
      }
      rows.append(row);
    }
    body.replaceChildren(rows);
    if (focused) body.querySelector(`[data-date="${focused}"] button`)?.focus({ preventScroll: true });
    renderDetails();
    renderStatus();
  }

  function renderDetails() {
    const restoreClose = detail.contains(document.activeElement);
    body.querySelector('button[aria-expanded="true"]')?.setAttribute('aria-expanded', 'false');
    const active = days.get(selected);
    detail.hidden = !active;
    detail.replaceChildren();
    if (active) {
      body.querySelector(`[data-date="${selected}"] button`)?.setAttribute('aria-expanded', 'true');
      const detailHeader = node('div', undefined, 'calendar-detail-header');
      const heading = node('h3', `${selected} · ${active.length}条标注`);
      heading.id = 'calendar-detail-title';
      detailHeader.append(heading);
      const closeButton = node('button', undefined, 'calendar-detail-close');
      closeButton.type = 'button';
      closeButton.setAttribute('aria-label', '关闭当日标注');
      closeButton.setAttribute('aria-describedby', heading.id);
      closeButton.append(closeIcon());
      closeButton.addEventListener('click', () => closeDetails({ restoreFocus: true }));
      detailHeader.append(closeButton);
      detail.append(detailHeader);
      const list = node('ul');
      for (const entry of active) {
        const item = node('li');
        if (entry.source) {
          const sourceClass = entry.kind === 'stage' ? 'calendar-source calendar-source--stage' : 'calendar-source';
          item.append(node('span', entry.source, sourceClass));
        }
        item.append(document.createTextNode(entry.text));
        list.append(item);
      }
      detail.append(list);
      if (restoreClose) closeButton.focus({preventScroll:true});
    }
  }

  function renderStatus() {
    let message = '';
    if (orderApp?.status !== 'ready') message = '订单分析暂未接入，无法显示标注';
    else if (errors.length) message = errors.join('、') + '暂未加载';
    else if (pending) message = '正在读取订单标注…';
    else if (!monthHasNotes) message = currentMonthButton?.disabled ? '本月暂无订单标注' : '该月暂无订单标注';
    status.textContent = message;
    retry.hidden = !errors.length;
  }

  function hide() {
    request?.abort();
    cancelAnimationFrame(pendingFrame);
    request = null;
  }
  async function refresh({ force = false } = {}) {
    const identity = JSON.stringify(window.planHubFrameAccount.current);
    if (!force && request && accountKey === identity) return;
    hide();
    if (accountKey !== identity) {
      accountKey = identity;
      selected = null;
      days.clear();
      body.replaceChildren();
    }
    errors = [];
    if (orderApp?.status !== 'ready') { render(); return; }
    const controller = new AbortController();
    request = controller;
    pending = 2;
    if (body.childElementCount) renderStatus();
    else render();

    // Coalesce fast feeds, but still show a slow feed's counterpart as soon as possible.
    let manual = [], subjects = [];
    function applyResults() {
      if (request !== controller) return;
      days = indexDays(manual, subjects);
      if (!pending) {
        request = null;
        if (!days.has(selected)) selected = null;
      }
      render();
    }
    async function read(path, field, label, apply) {
      try {
        const response = await fetch(orderApp.url + path, { cache: 'no-store', redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
        if (request !== controller) return;
        if (onDenied && (response.status === 401 || response.status === 403)) {
          hide();
          days.clear();
          selected = null;
          pending = 0;
          errors = [label];
          render();
          onDenied(orderApp);
          return;
        }
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const data = await response.json();
        if (!Array.isArray(data?.[field])) throw new Error('Invalid order feed');
        if (request === controller) apply(data[field]);
      } catch {
        if (request === controller) { apply([]); errors.push(label); }
      } finally {
        if (request === controller) {
          pending--;
          if (pending) pendingFrame = requestAnimationFrame(applyResults);
          else {
            cancelAnimationFrame(pendingFrame);
            applyResults();
          }
        }
      }
    }
    await Promise.all([
      read('api/annotations', 'entries', '订单批注', rows => { manual = rows; }),
      read('api/catalog', 'subjects', '阶段事件', rows => { subjects = rows; })
    ]);
  }
  for (const button of panel.querySelectorAll('[data-month-step]')) {
    button.addEventListener('click', () => {
      const step = Number(button.dataset.monthStep);
      if (step) month.setUTCMonth(month.getUTCMonth() + step);
      else month = new Date(today().slice(0, 7) + '-01T00:00:00Z');
      selected = null;
      render();
    });
  }
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape' && selected) {
      event.stopPropagation();
      closeDetails({ restoreFocus: true });
    }
  });
  retry.addEventListener('click', () => void refresh({ force: true }));
  return { refresh, hide };
}
