import { validateConfig, routeFromHash, orderedApps } from './config.js';
import { createOrderCalendar } from './order-calendar.js';
import { stages } from './workflow.js';

const $ = id => document.getElementById(id);
const paths = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  chart: '<path d="M4 3v17h17M8 15v-4m5 4V6m5 9v-6"/>',
  box: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 5v10l9 4 9-4V8M12 13v9M7.5 5.5l9 5"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18M8 15h2m4 0h2m-8 3h2"/>',
  trend: '<path d="M3 17 9 11l4 4 8-10M15 5h6v6"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3M16 5a3 3 0 0 1 0 6m3 10v-3a6 6 0 0 0-2-4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M5 21v-2a7 7 0 0 1 14 0v2"/>',
  layers: '<path d="m12 3 10 5-10 5L2 8l10-5Zm-10 9 10 5 10-5M2 16l10 5 10-5"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m4-11 3 3-3 3"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  sliders: '<path d="M4 21v-7m0-4V3m8 18v-9m0-4V3m8 18v-3m0-4V3"/><path d="M1 14h6m2-6h6m2 10h6"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 2M18 18A8 8 0 0 1 5 16"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>'
};
function icon(name) {
  const host = document.createElement('span');
  host.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.grid}</svg>`;
  return host.firstElementChild;
}
document.querySelectorAll('[data-icon]').forEach(el => el.replaceChildren(icon(el.dataset.icon)));
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  $('main').focus();
});
const labels = { ready: '已接入', pending: '待接入', maintenance: '维护中' };
let config, calendar, current = 'home', sequence = 0, controller, timer, activeFrame;
const appFrames = new Map();

const accountApps = new Set(['sop', 'vehicle-config']);
function deliverFrameAccount(entry) {
  if (entry.ready && !entry.disposed && accountApps.has(entry.app.id) && frameIsValid(entry)) {
    window.planHubFrameAccount.send(entry.node.contentWindow);
  }
}
window.addEventListener('planhub-account-change', () => appFrames.forEach(deliverFrameAccount));

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
const shell = document.querySelector('.shell');
const sidebar = document.querySelector('.sidebar');
const navToggle = $('nav-toggle');
const sidebarPreferenceKey = 'planhub:sidebar';

function setNavigationOpen(open) {
  shell.classList.toggle('nav-open', open);
  const label = open ? '收起应用导航' : '展开应用导航';
  navToggle.setAttribute('aria-expanded', String(open));
  navToggle.setAttribute('aria-label', label);
  navToggle.title = label;
}

try {
  setNavigationOpen(localStorage.getItem(sidebarPreferenceKey) === 'expanded');
} catch {
  // The sidebar still works when the browser blocks storage.
}

navToggle.addEventListener('click', () => {
  const open = !shell.classList.contains('nav-open');
  setNavigationOpen(open);
  try {
    localStorage.setItem(sidebarPreferenceKey, open ? 'expanded' : 'collapsed');
  } catch {
    // Keep the selection for the current page.
  }
});

function renderNavigation() {
  $('app-nav').replaceChildren();
  for (const app of orderedApps(config.apps)) {
    const link = element('a', 'nav-item');
    link.href = `#/app/${app.id}`;
    link.dataset.app = app.id;
    const name = app.status === 'ready' ? app.name : `${app.name} · ${labels[app.status]}`;
    link.setAttribute('aria-label', name);
    link.title = name;
    link.append(icon(app.icon), element('span', 'nav-label', app.name));
    if (app.status !== 'ready') {
      const dot = element('span', 'nav-pending');
      dot.setAttribute('aria-hidden', 'true');
      link.append(dot);
    }
    $('app-nav').append(link);
  }
}
function appEntry(app, className) {
  if (app.status !== 'ready') return element('div', className);
  const link = element('a', className);
  link.href = `#/app/${app.id}`;
  return link;
}

function taskEntry(app, title) {
  const row = appEntry(app, 'task-entry');
  const symbol = element('span', 'task-symbol');
  symbol.append(icon(app.icon));
  row.append(symbol, element('span', 'task-title', title));
  const destination = element('span', 'task-destination', app.name);
  if (app.status === 'ready') destination.append(icon('arrow'));
  else destination.append(element('span', 'app-status', labels[app.status]));
  row.append(destination);
  return row;
}

function renderWorkflow() {
  const apps = new Map(config.apps.map(app => [app.id, app]));
  const stageGroup = $('workflow-stages');
  function selectStage(stage, selectedButton) {
    for (const button of stageGroup.children) {
      button.setAttribute('aria-pressed', String(button === selectedButton));
    }
    $('selected-stage').textContent = stage.name;
    const tasks = $('workflow-tasks');
    tasks.replaceChildren();
    for (const { title, appId } of stage.tasks) {
      const app = apps.get(appId);
      if (!app) continue;
      const item = element('li');
      item.append(taskEntry(app, title));
      tasks.append(item);
    }
    if (!tasks.children.length) tasks.append(element('li', 'workflow-empty', '此阶段暂无已登记的办事入口'));
  }
  for (const [index, stage] of stages.entries()) {
    const button = element('button', 'stage-card');
    button.type = 'button';
    button.setAttribute('aria-controls', 'workflow-tasks');
    const number = element('span', 'stage-number', String(index + 1).padStart(2, '0'));
    button.append(number, element('strong', 'stage-title', stage.name), element('span', 'stage-subjects', stage.subjects));
    button.addEventListener('click', () => selectStage(stage, button));
    stageGroup.append(button);
  }
  selectStage(stages[0], stageGroup.firstElementChild);
  const sop = apps.get('sop');
  if (sop) {
    $('plan-records').append(taskEntry(sop, '查看版本与历史快照'));
    $('records-panel').hidden = false;
  }
}

function renderDirectory() {
  const list = $('home-apps');
  list.replaceChildren();
  for (const app of orderedApps(config.apps)) {
    const ready = app.status === 'ready';
    const item = element('li');
    const card = appEntry(app, 'app-card');
    const symbol = element('span', 'app-symbol');
    symbol.append(icon(app.icon));
    card.append(symbol, element('h3', 'app-name', app.name));
    if (ready) {
      card.append(icon('arrow'));
    } else {
      card.append(element('span', 'app-status', labels[app.status]));
    }
    if (app.description) card.append(element('p', 'app-description', app.description));
    item.append(card);
    list.append(item);
  }
}

function alignSidebar(entry) {
  if (entry?.headerBottom) shell.style.setProperty('--app-header-bottom', entry.headerBottom + 'px');
  else shell.style.removeProperty('--app-header-bottom');
}
window.addEventListener('message', event => {
  if (event.origin !== location.origin || !activeFrame || event.source !== activeFrame.node.contentWindow) return;
  const data = event.data;
  if (data?.type !== 'planhub:header-layout' || !Number.isFinite(data.bottom) || data.bottom < 64 || data.bottom > activeFrame.node.clientHeight) return;
  activeFrame.headerBottom = data.bottom;
  alignSidebar(activeFrame);
});

function discardFrame(entry) {
  if (!entry) return;
  entry.disposed = true;
  entry.node.remove();
  if (appFrames.get(entry.app.id) === entry) appFrames.delete(entry.app.id);
  if (activeFrame === entry) {
    activeFrame = null;
    alignSidebar(null);
  }
}
function frameIsValid(entry) {
  try {
    const doc = entry.node.contentDocument;
    const url = new URL(entry.node.contentWindow.location.href);
    return !!doc?.body && url.origin === location.origin && url.pathname.startsWith(entry.app.url);
  } catch {
    return false;
  }
}
function stopLoading() {
  alignSidebar(null);
  sequence++;
  controller?.abort();
  clearTimeout(timer);
  if (activeFrame?.ready) {
    activeFrame.node.hidden = true;
    activeFrame.node.removeAttribute('id');
  } else {
    discardFrame(activeFrame);
  }
  activeFrame = null;
}
function overlay(title, detail, loading = false) {
  $('frame-overlay').hidden = false;
  $('frame-spinner').hidden = !loading;
  $('retry-app').hidden = loading || config.apps.find(app => app.id === current)?.status !== 'ready';
  $('frame-message').textContent = title;
  $('frame-detail').textContent = detail;
}
async function openApp(app, { reload = false } = {}) {
  stopLoading();
  const ownSequence = sequence;
  $('app-title').textContent = app.name;
  $('retry-app').hidden = app.status !== 'ready';
  if (reload || app.status !== 'ready') discardFrame(appFrames.get(app.id));
  if (app.status !== 'ready') {
    overlay(app.status === 'maintenance' ? '应用正在维护' : '应用尚未接入', app.status === 'maintenance' ? '请稍后重试，或先返回工作台使用其他应用。' : '该应用接入完成后将在这里开放，请先使用工作台中已接入的应用。');
    return;
  }
  const retained = appFrames.get(app.id);
  if (retained?.ready && frameIsValid(retained)) {
    activeFrame = retained;
    retained.node.id = 'app-frame';
    retained.node.hidden = false;
    alignSidebar(retained);
    $('frame-overlay').hidden = true;
    return;
  }
  discardFrame(retained);
  overlay('正在打开' + app.name, '正在连接业务应用，请稍候…', true);
  controller = new AbortController();
  const signal = controller.signal;
  timer = setTimeout(() => {
    if (ownSequence !== sequence) return;
    controller.abort();
    discardFrame(activeFrame);
    sequence++;
    overlay('应用加载超时', '服务暂未响应。请点击“重新加载”重试，或联系应用负责人检查服务。');
  }, config.platform.loadTimeoutMs);
  try {
    // Probe only a new document. Switching apps preserves the live page, not an HTTP/data cache.
    const response = await fetch(app.url, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store', signal });
    if (ownSequence !== sequence) return;
    if (!response.ok && response.status !== 405 && response.status !== 501) {
      const description = { 401: '当前登录未通过验证，请检查 Windows 登录或联系管理员。', 403: '当前账号没有访问权限，请联系管理员。', 404: '尚未找到应用页面，请联系负责人完成发布。', 502: '业务服务暂不可用，请联系应用负责人。', 503: '业务服务正在维护，请稍后重试。' };
      throw new Error(description[response.status] || `服务返回 HTTP ${response.status}，请稍后重试。`);
    }
    const finalUrl = new URL(response.url);
    if (finalUrl.origin !== location.origin || !finalUrl.pathname.startsWith(app.url)) throw new Error('应用跳转到了约定路径之外，请联系负责人检查认证或路由配置。');
    if (/\bDENY\b/i.test(response.headers.get('x-frame-options') || '') || /frame-ancestors\s+'none'/i.test(response.headers.get('content-security-policy') || '')) throw new Error('该应用禁止嵌入工作区，请联系负责人调整同源嵌入配置。');
    const node = element('iframe');
    const entry = { app, node, ready: false, disposed: false };
    activeFrame = entry;
    appFrames.set(app.id, entry);
    node.id = 'app-frame';
    node.dataset.app = app.id;
    node.title = `${app.name}工作区`;
    node.referrerPolicy = 'same-origin';
    const failed = (title, detail) => {
      if (entry.disposed) return;
      const wasActive = activeFrame === entry;
      discardFrame(entry);
      if (wasActive) {
        clearTimeout(timer);
        overlay(title, detail);
      }
    };
    node.addEventListener('load', () => {
      if (entry.disposed) return;
      if (!frameIsValid(entry)) {
        failed('应用未能显示', '请联系应用负责人检查页面错误、同源地址和 iframe 嵌入设置，再重新加载。');
        return;
      }
      entry.ready = true;
      deliverFrameAccount(entry);
      if (activeFrame === entry) {
        clearTimeout(timer);
        $('frame-overlay').hidden = true;
      }
    });
    node.addEventListener('error', () => failed('应用连接失败', '请检查网络后重新加载，或联系应用负责人。'));
    node.src = app.url;
    $('frame-container').append(node);
  } catch (error) {
    if (ownSequence !== sequence || signal.aborted) return;
    clearTimeout(timer);
    discardFrame(activeFrame);
    overlay('暂时无法打开应用', error instanceof TypeError ? '无法连接业务应用，请检查网络或联系应用负责人。' : error.message);
  }
}
function navigate() {
  if (!config) return;
  current = routeFromHash(location.hash, config);
  const canonical = current === 'home' ? '#/home' : `#/app/${current}`;
  if (location.hash !== canonical) history.replaceState(null, '', canonical);
  const app = config.apps.find(app => app.id === current);
  $('home-view').hidden = current !== 'home';
  $('app-view').hidden = current === 'home';
  document.title = app ? `${app.name} · ${config.platform.name}` : config.platform.name;
  document.querySelectorAll('.nav-item').forEach(link => {
    const active = (link.dataset.app || 'home') === current;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  });
  if (app) {
    calendar.hide();
    openApp(app);
  } else {
    stopLoading();
    void calendar.refresh();
  }
}
async function boot() {
  try {
    const response = await fetch('./config/apps.json', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`配置请求失败（HTTP ${response.status}）`);
    config = validateConfig(await response.json());
    window.planHubFrameAccount.configure(response.headers.get('PlanHub-Account-Parent-Origin'));
    if (response.headers.get('PlanHub-Local-Preview') === '1') window.planHubFrameAccount.useLocalPreview();
    const brand = sidebar.querySelector('.brand');
    brand.setAttribute('aria-label', config.platform.name);
    brand.title = config.platform.name;
    $('brand-organization').textContent = config.platform.organization || '智选车';
    const brandName = $('brand-name');
    const shortName = config.platform.shortName || config.platform.name;
    if (brandName.textContent !== shortName) brandName.textContent = shortName;
    $('home-title').textContent = config.platform.name;
    renderNavigation();
    renderWorkflow();
    calendar = createOrderCalendar($('workbench-calendar'), config.apps.find(app => app.id === 'orderiq'));
    renderDirectory();
    $('boot-state').hidden = true;
    navigate();
  } catch (error) {
    const title = element('h1', '', '工作空间暂时无法加载');
    const hint = element('p', '', location.protocol === 'file:' ? '请通过本地预览服务或 IIS 地址打开门户，不要直接双击 HTML 文件。' : `请检查应用配置后重试。${error.message}`);
    const retry = element('button', 'secondary-button', '重新加载');
    retry.addEventListener('click', () => location.reload());
    $('boot-state').replaceChildren(title, hint, retry);
  }
}
$('retry-app').addEventListener('click', () => { const app = config.apps.find(a => a.id === current); if (app) openApp(app, { reload: true }); });
window.addEventListener('hashchange', navigate);
boot();

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && current === 'home') void calendar?.refresh();
});
