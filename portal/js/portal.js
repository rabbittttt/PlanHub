import { validateConfig, routeFromHash, orderedApps } from './config.js';
import { createReconciliationPanel } from './reconciliation.js';
import { createAccessAdmin } from './access-admin.js';
import { createOrderBrief } from './order-brief.js';
import { createOrderCalendar } from './order-calendar.js';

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
  shield: '<path d="m12 3 8 3v5c0 5-3 8-8 11-5-3-8-6-8-11V6l8-3Z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m4-11 3 3-3 3"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  sliders: '<path d="M4 21v-7m0-4V3m8 18v-9m0-4V3m8 18v-3m0-4V3"/><path d="M1 14h6m2-6h6m2 10h6"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 2M18 18A8 8 0 0 1 5 16"/>',
  'chevron-left': '<path d="m15 18-6-6 6-6"/>',
  'chevron-right': '<path d="m9 18 6-6-6-6"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>'
};
function icon(name) {
  const host = document.createElement('span');
  host.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${Object.hasOwn(paths, name) ? paths[name] : paths.grid}</svg>`;
  return host.firstElementChild;
}
document.querySelectorAll('[data-icon]').forEach(el => el.replaceChildren(icon(el.dataset.icon)));
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  $('main').focus();
});
const labels = { ready: '已接入', pending: '待接入', maintenance: '维护中' };
let config, calendar, reconciliation, brief, current = null, sequence = 0, controller, timer, activeFrame;
const appFrames = new Map();
const initialHome = $('home-view').cloneNode(true);
let scoped = false, previousAccount, registryRequest, waitingForSession = false;
const embedded = window.parent !== window;
// An HTTP navigation may have no Fetch Metadata. Never select HIMA in a
// top-level window, even if the gateway could not distinguish the navigation.
const bootstrap = document.querySelector('meta[name="planhub-hima"]');
bootstrap?.remove();
const hima = embedded && bootstrap;
let himaSequence = 0, himaSession = null;
// A sleeping tab can outlive both its shell ticket and the per-app routes.
// Fetch the same public shell without navigating or waiting for another parent message.
async function renewHima(employee, signal) {
  const shell = await fetch('./index.html', {
    headers:{'X-PlanHub-Hima-Refresh':'1'}, mode:'same-origin', credentials:'omit',
    cache:'no-store', redirect:'error', signal
  });
  if (!shell.ok) throw new Error('工作台会话更新失败');
  const ticket = new DOMParser().parseFromString(await shell.text(), 'text/html')
    .querySelector('meta[name="planhub-hima"]')?.content;
  signal.throwIfAborted();
  if (!/^[a-f0-9]{48}$/.test(ticket)) throw new Error('请重新打开 HIMA 中的工作台');
  hima.content = ticket;
  await bindHima(employee, signal);
}

const sessionHeaders = () => hima ? {'X-PlanHub-Hima-Session':himaSession} : {};
async function bindHima(employee, signal) {
  const response = await fetch('./api/planhub/hima', {
    method:'POST', cache:'no-store', credentials:'omit', redirect:'error', signal,
    keepalive: !employee,
    headers:{'X-PlanHub-Hima-Ticket':hima.content, 'X-PlanHub-Hima-Sequence':String(++himaSequence),
      ...(employee && {'X-PlanHub-Hima-Account':employee})}
  });
  if (!response.ok) throw new Error('HIMA 会话已失效');
  if (!employee) return;
  const result = await response.json();
  if (result.account !== employee || !/^[a-f0-9]{48}$/.test(result.session)) throw new Error('HIMA 账号不匹配');
  if (!signal.aborted) himaSession = result.session;
}

const accountApps = new Set(['sop', 'vehicle-config']);
function deliverFrameAccount(entry) {
  if (entry.ready && !entry.disposed && accountApps.has(entry.app.id) && frameIsValid(entry)) {
    window.planHubFrameAccount.send(entry.node.contentWindow);
  }
}
window.addEventListener('planhub-account-change', () => {
  const account = window.planHubFrameAccount.reportedAccount;
  // The first parent message can arrive after boot. Only a switch or sign-out
  // invalidates the current session. The server alone decides the new scope.
  const changed = scoped && account !== previousAccount && (previousAccount !== undefined || !account);
  previousAccount = account;
  if (changed) {
    registryRequest?.controller.abort();
    himaSession = null;
    waitingForSession = false;
    clearWorkspace();
    if (account) void refreshRegistry();
    else {
      if (hima) void bindHima(null).catch(() => {});
      $('boot-state').replaceChildren(element('h1', '', '已退出登录'));
    }
    return;
  }
  appFrames.forEach(deliverFrameAccount);
  if (current === 'home') {
    void reconciliation?.refresh();
    void calendar?.refresh();
  }
});

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
const shell = document.querySelector('.shell');
const sidebar = document.querySelector('.sidebar');
const brand = sidebar.querySelector('.brand');
const navToggle = $('nav-toggle');
const navBackdrop = $('nav-backdrop');
const navTooltip = $('nav-tooltip');
const primaryNav = $('primary-navigation');
const manageAccess = element('button', 'nav-item');
manageAccess.id = 'access-manage';
manageAccess.type = 'button';
manageAccess.hidden = true;
manageAccess.dataset.tooltip = '权限管理';
manageAccess.setAttribute('aria-label', '权限管理');
manageAccess.setAttribute('aria-haspopup', 'dialog');
manageAccess.setAttribute('aria-controls', 'access-admin');
manageAccess.append(icon('shield'), element('span', 'nav-label', '权限管理'));
navToggle.before(manageAccess);

function recheckAccess() {
  registryRequest?.controller.abort();
  void refreshRegistry();
}
const admin = createAccessAdmin({onSaved: recheckAccess, onDenied: recheckAccess, sessionHeaders});
manageAccess.addEventListener('click', () => {
  hideTooltip();
  if (!manageAccess.hidden) admin.open();
});
const mobileMedia = window.matchMedia('(max-width: 640px)');
const sidebarPreferenceKey = 'planhub:sidebar';
let tooltipTarget = null;

function hideTooltip() {
  tooltipTarget = null;
  if (navTooltip) navTooltip.hidden = true;
}

function showTooltip(target) {
  if (!navTooltip || shell.classList.contains('nav-open') || !target?.dataset.tooltip) {
    hideTooltip();
    return;
  }
  tooltipTarget = target;
  const rect = target.getBoundingClientRect();
  const scale = parseFloat(getComputedStyle(document.body).zoom) || 1;
  navTooltip.textContent = target.dataset.tooltip;
  navTooltip.style.left = `${Math.round(rect.right / scale + 10)}px`;
  navTooltip.style.top = `${Math.round((rect.top + rect.height / 2) / scale)}px`;
  navTooltip.hidden = false;
}

function persistSidebar(open) {
  try {
    localStorage.setItem(sidebarPreferenceKey, open ? 'expanded' : 'collapsed');
  } catch {
    // Keep the selection for the current page.
  }
}

function firstSidebarControl() {
  return sidebar.querySelector('a[href]:not([hidden]),button:not([hidden])');
}

function syncDrawer() {
  const modal = mobileMedia.matches && shell.classList.contains('nav-open');
  $('main').inert = modal;
  document.querySelector('.skip-link').inert = modal;
  if (modal) (primaryNav.querySelector('[aria-current="page"]:not([hidden])') || firstSidebarControl()).focus();
}
mobileMedia.addEventListener('change', syncDrawer);

function setNavigationOpen(open) {
  shell.classList.toggle('nav-open', open);
  const label = open ? '收起应用导航' : '展开应用导航';
  navToggle.setAttribute('aria-expanded', String(open));
  navToggle.setAttribute('aria-label', label);
  navToggle.dataset.tooltip = label;
  if (open) hideTooltip();
  syncDrawer();
}

try {
  setNavigationOpen(localStorage.getItem(sidebarPreferenceKey) === 'expanded');
} catch {
  // The sidebar still works when the browser blocks storage.
}

navToggle.addEventListener('click', () => {
  const open = !shell.classList.contains('nav-open');
  setNavigationOpen(open);
  persistSidebar(open);
});

navBackdrop.addEventListener('click', () => {
  setNavigationOpen(false);
  navToggle.focus();
  persistSidebar(false);
});

sidebar.addEventListener('click', event => {
  if (mobileMedia.matches && shell.classList.contains('nav-open') && event.target.closest('.nav-item, .brand[href]')) {
    setNavigationOpen(false);
    persistSidebar(false);
  }
});

sidebar.addEventListener('pointerover', event => {
  if (event.pointerType === 'touch') return;
  const target = event.target.closest('[data-tooltip]');
  if (target && sidebar.contains(target)) {
    if (target !== tooltipTarget) showTooltip(target);
  } else {
    hideTooltip();
  }
});
sidebar.addEventListener('pointerleave', hideTooltip);
sidebar.addEventListener('focusin', event => {
  const target = event.target.closest('[data-tooltip]');
  if (target && target.matches(':focus-visible')) showTooltip(target);
});
sidebar.addEventListener('focusout', event => {
  if (!sidebar.contains(event.relatedTarget) || !event.relatedTarget?.closest?.('[data-tooltip]')) hideTooltip();
});
primaryNav.addEventListener('scroll', hideTooltip);

document.addEventListener('keydown', event => {
  if (!mobileMedia.matches || !shell.classList.contains('nav-open')) return;
  if (event.key === 'Tab') {
    const first = firstSidebarControl();
    const boundary = event.shiftKey ? first : navToggle;
    if (document.activeElement === boundary) {
      event.preventDefault();
      (event.shiftKey ? navToggle : first).focus();
    }
  }
  if (event.key === 'Escape') {
    setNavigationOpen(false);
    persistSidebar(false);
    navToggle.focus();
  }
});

function setHomeAccess(allowed) {
  $('home-link').hidden = !allowed;
  if (allowed) {
    brand.href = '#/home';
    brand.setAttribute('aria-label', config.platform.name);
  } else {
    brand.removeAttribute('href');
    brand.removeAttribute('aria-label');
  }
}

function renderNavigation() {
  $('app-nav').replaceChildren();
  for (const app of orderedApps(config.apps)) {
    const link = element('a', 'nav-item');
    link.href = `#/app/${app.id}`;
    link.dataset.app = app.id;
    const name = app.status === 'ready' ? app.name : `${app.name} · ${labels[app.status]}`;
    link.setAttribute('aria-label', name);
    link.dataset.tooltip = name;
    link.append(icon(app.icon), element('span', 'nav-label', app.name));
    if (app.status !== 'ready') {
      const dot = element('span', 'nav-pending');
      dot.setAttribute('aria-hidden', 'true');
      link.append(dot);
    }
    $('app-nav').append(link);
  }
}
function initializeHome() {
  $('home-title').textContent = config.platform.name;
  const sop = config.apps.find(app => app.id === 'sop');
  const order = config.apps.find(app => app.id === 'orderiq');
  const denied = scoped ? summaryDenied : null;
  $('reconciliation-panel').hidden = scoped && !sop;
  $('workbench-calendar').hidden = scoped && !order;
  if (!scoped || sop) reconciliation = createReconciliationPanel($('reconciliation-panel'), sop, denied);
  if (order?.status === 'ready') {
    brief = createOrderBrief($('order-brief'), order, {
      timeout: config.platform.loadTimeoutMs, activeFrame: () => activeFrame, documentStatus, onDenied: denied
    });
  }
  if (!scoped || order) calendar = createOrderCalendar($('workbench-calendar'), order, denied);
  document.querySelector('.home-directory').hidden = scoped && config.apps.length === 0;
  renderDirectory();
}

function renderDirectory() {
  const list = $('home-apps');
  list.replaceChildren();
  for (const app of orderedApps(config.apps)) {
    const item = element('li');
    if (app.status === 'ready') {
      const link = element('a', 'app-entry');
      link.href = `#/app/${app.id}`;
      if (app.description) link.title = app.description;
      link.append(icon(app.icon), element('span', '', app.name));
      item.append(link);
    } else {
      const unavailable = element('span', 'app-unavailable', `${app.name} · ${labels[app.status]}`);
      if (app.description) unavailable.title = app.description;
      item.append(unavailable);
    }
    list.append(item);
  }
}

function discardFrame(entry) {
  if (!entry) return;
  entry.disposed = true;
  entry.node.remove();
  if (appFrames.get(entry.app.id) === entry) appFrames.delete(entry.app.id);
  if (activeFrame === entry) activeFrame = null;
}
function frameIsValid(entry) {
  try {
    const url = new URL(entry.node.contentWindow.location.href);
    return url.origin === location.origin && url.pathname.startsWith(entry.app.url);
  } catch {
    return false;
  }
}
// A successful HEAD cannot establish the status of the document that actually loaded.
function documentStatus(entry) {
  if (!frameIsValid(entry)) return null;
  const navigation = entry.node.contentWindow.performance.getEntriesByType('navigation')[0];
  if (navigation?.responseStatus) return navigation.responseStatus;
  const first = navigation?.serverTiming?.[0];
  return first?.name === 'planhub-document' ? Number(first.description) : 0;
}

function failureDetail(status) {
  const descriptions = {
    401: '当前登录未通过验证，请检查 Windows 登录或联系管理员。',
    403: '当前账号没有访问权限，请联系管理员。',
    404: '尚未找到应用页面，请联系负责人完成发布。',
    502: '业务服务暂不可用，请联系应用负责人。',
    503: '业务服务暂不可用，请稍后重试。'
  };
  return descriptions[status] || `服务返回 HTTP ${status}，请稍后重试。`;
}

function stopLoading() {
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
const statusIcons = { error: 'alert', maintenance: 'wrench', pending: 'info' };
function overlay(title, detail, loading = false, tone = 'error') {
  $('frame-overlay').hidden = false;
  $('frame-spinner').hidden = !loading;
  const statusIcon = $('frame-status-icon');
  if (loading) {
    statusIcon.hidden = true;
    delete statusIcon.dataset.tone;
    statusIcon.replaceChildren();
  } else {
    statusIcon.hidden = false;
    statusIcon.dataset.tone = tone;
    statusIcon.replaceChildren(icon(statusIcons[tone] || 'alert'));
  }
  $('retry-app').hidden = loading || config.apps.find(app => app.id === current)?.status !== 'ready';
  $('back-home').hidden = loading || !config.platform.canAccessHome;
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
    const tone = app.status === 'maintenance' ? 'maintenance' : 'pending';
    overlay(app.status === 'maintenance' ? '应用正在维护' : '应用尚未接入', app.status === 'maintenance' ? '请稍后重试，或先返回工作台使用其他应用。' : '该应用接入完成后将在这里开放，请先使用工作台中已接入的应用。', false, tone);
    return;
  }
  const retained = appFrames.get(app.id);
  if (retained?.ready && frameIsValid(retained)) {
    activeFrame = retained;
    retained.node.id = 'app-frame';
    retained.node.hidden = false;
    brief?.deliver(retained);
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
    overlay('应用加载超时', '服务暂未响应。请点击“重新加载”重试，或联系应用负责人检查服务。', false, 'error');
  }, config.platform.loadTimeoutMs);
  try {
    // Probe only a new document. Switching apps preserves the live page, not an HTTP/data cache.
    const response = await fetch(app.url, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store', signal });
    if (ownSequence !== sequence) return;
    if (!response.ok && response.status !== 405 && response.status !== 501) {
      if (scoped && (response.status === 401 || response.status === 403)) void refreshRegistry();
      throw new Error(failureDetail(response.status));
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
        overlay(title, detail, false, 'error');
      }
    };
    node.addEventListener('load', () => {
      if (entry.disposed) return;
      const status = documentStatus(entry);
      if (status === null) {
        failed('应用未能显示', '请联系应用负责人检查页面错误、同源地址和 iframe 嵌入设置，再重新加载。');
        return;
      }
      if (status >= 400) {
        failed('暂时无法打开应用', failureDetail(status));
        if (scoped && (status === 401 || status === 403)) void refreshRegistry();
        return;
      }
      entry.ready = true;
      deliverFrameAccount(entry);
      if (activeFrame === entry) {
        clearTimeout(timer);
        brief?.deliver(entry);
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
    overlay('暂时无法打开应用', error instanceof TypeError ? '无法连接业务应用，请检查网络或联系应用负责人。' : error.message, false, 'error');
  }
}
function navigate() {
  if (!config) return;
  current = routeFromHash(location.hash, config);
  const canonical = !current ? '#/no-access' : current === 'home' ? '#/home' : `#/app/${current}`;
  if (location.hash !== canonical) history.replaceState(null, '', canonical);
  const app = config.apps.find(app => app.id === current);
  $('home-view').hidden = current !== 'home';
  $('app-view').hidden = !app;
  $('empty-directory').hidden = !scoped || config.apps.length > 0;
  document.title = app ? `${app.name} · ${config.platform.name}` : config.platform.name;
  primaryNav.querySelectorAll('.nav-item').forEach(link => {
    const active = (link.dataset.app || 'home') === current;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  });
  brief?.navigate(current);
  if (app) {
    reconciliation?.hide();
    calendar?.hide();
    openApp(app);
  } else if (current === 'home') {
    stopLoading();
    void reconciliation?.refresh();
    void calendar?.refresh();
  }
}
// Discard both visible and retained documents, pending loads and summary
// handlers. A fresh home subtree cannot receive a late result from the old one.
function clearWorkspace() {
  admin.reset();
  manageAccess.hidden = true;
  stopLoading();
  appFrames.forEach(discardFrame);
  reconciliation?.hide();
  calendar?.hide();
  brief?.dispose();
  config = calendar = reconciliation = brief = current = null;
  setHomeAccess(false);
  $('empty-directory').hidden = true;
  hideTooltip();
  document.title = initialHome.querySelector('#home-title').textContent;
  $('app-title').textContent = '';
  $('app-nav').hidden = false;
  $('app-nav').replaceChildren();
  $('home-view').replaceWith(initialHome.cloneNode(true));
  $('app-view').hidden = true;
  $('boot-state').replaceChildren(element('h1', '', '正在准备工作空间'));
  $('boot-state').hidden = false;
}

function summaryDenied(app) {
  // A late home response must not discard a live draft in the active application.
  if (current === 'home') discardFrame(appFrames.get(app.id));
  void refreshRegistry();
}

// Recheck before revealing retained frames. Never reuse a response from a
// previous account, and never re-open a denied URL if the scope is unchanged.
function refreshRegistry() {
  if (!registryRequest || registryRequest.controller.signal.aborted) {
    const controller = new AbortController();
    registryRequest = { controller, result: readRegistry(controller.signal) };
  }
  return registryRequest.result;
}

async function readRegistry(signal) {
  let transient = true;
  try {
    const account = window.planHubFrameAccount;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
    if (hima && !himaSession) await bindHima(account.reportedAccount, timeout);
    if (signal.aborted) return false;
    const readConfig = () => fetch('./config/apps.json', {
      // Only standalone navigation may initiate a Windows challenge.
      headers: embedded ? sessionHeaders() : { 'X-PlanHub-Login': 'windows' },
      cache: 'no-store', redirect: 'error', signal: timeout
    });
    let response = await readConfig();
    if (signal.aborted) return false;
    if (response.status === 403 && hima && response.headers.get('PlanHub-Session') === 'hima-expired') {
      transient = false;
      await renewHima(account.reportedAccount, timeout);
      if (signal.aborted) return false;
      response = await readConfig();
    } else if (response.status === 403 && !embedded && config) {
      // A standalone Windows session may need a fresh negotiation after wake.
      response = await readConfig();
    }
    if (signal.aborted) return false;
    transient = response.status >= 500;
    if (embedded && response.status === 401 && response.headers.get('PlanHub-Session') === 'required') {
      waitingForSession = true;
      clearWorkspace();
      const retry = element('button', 'primary-button', '重新加载');
      retry.addEventListener('click', refreshRegistry);
      $('boot-state').replaceChildren(element('h1', '', '工作台未收到服务端登录信息'), retry);
      return false;
    }
    if (!embedded && response.status === 401) throw new DOMException('Windows 登录未通过或已取消，请点击“重新加载”或刷新页面重新输入账号密码。', 'NotAllowedError');
    if (response.status === 403) throw new DOMException('当前会话未获授权，请重新登录后再试。', 'NotAllowedError');
    if (!response.ok) throw new Error('配置请求失败（HTTP ' + response.status + '）');
    const next = validateConfig(await response.json());
    if (signal.aborted) return false;
    waitingForSession = false;
    const verified = response.headers.get('PlanHub-Account');
    if (hima) {
      if (!verified || verified !== account.reportedAccount || !next.platform.accessScope) throw new Error('HIMA 账号不匹配');
      const paths = JSON.parse(response.headers.get('PlanHub-Hima-Paths'));
      for (const app of next.apps) {
        if (!/^[a-f0-9]{48}$/.test(paths?.[app.id])) throw new Error('内嵌应用入口无效');
        app.url = '/hima-apps/' + paths[app.id] + app.url;
      }
    } else account.configure(response.headers.get('PlanHub-Account-Parent-Origin'), verified);
    if (verified && embedded && !account.current) {
      scoped = true;
      previousAccount = account.reportedAccount;
      clearWorkspace();
      $('boot-state').replaceChildren(element('h1', '', '等待匹配的门户账号'));
      return false;
    }
    const sameRoutes = !hima || next.apps.every(app =>
      config?.apps.some(previous => previous.id === app.id && previous.url === app.url));
    if (config && sameRoutes && next.platform.accessScope === config.platform.accessScope) {
      if ($('boot-state').hidden) return true;
      $('app-nav').hidden = false;
      setHomeAccess(config.platform.canAccessHome);
      manageAccess.hidden = !config.platform.canManageAccess;
      $('boot-state').hidden = true;
      navigate();
      return false;
    }
    if (config) clearWorkspace();
    if (response.headers.get('PlanHub-Local-Preview') === '1') window.planHubFrameAccount.useLocalPreview();
    scoped = Boolean(next.platform.accessScope);
    if (scoped && previousAccount === null) {
      $('boot-state').replaceChildren(element('h1', '', '已退出登录'));
      return false;
    }
    config = next;
    previousAccount = window.planHubFrameAccount.reportedAccount ?? undefined;
    brand.title = config.platform.name;
    $('brand-organization').textContent = config.platform.organization || '智选车';
    const brandName = $('brand-name');
    const shortName = config.platform.shortName || config.platform.name;
    if (brandName.textContent !== shortName) brandName.textContent = shortName;
    setHomeAccess(config.platform.canAccessHome);
    manageAccess.hidden = !scoped || !config.platform.canManageAccess;
    renderNavigation();
    if (scoped && !config.apps.length) {
      $('empty-directory').replaceChildren(element(config.platform.canAccessHome ? 'p' : 'h1', '', '当前账号暂无可访问的应用'));
    }
    if (config.platform.canAccessHome) initializeHome();
    else $('home-view').replaceChildren();
    $('boot-state').hidden = true;
    navigate();
    syncDrawer();
  } catch (error) {
    if (signal.aborted) return false;
    // Keep drafts concealed during a network outage. Only the same verified
    // scope may reveal them again. Invalid or refused registries are final.
    const retain = config && transient;
    if (retain) {
      hideTooltip();
      admin.reset();
      setHomeAccess(false);
      $('empty-directory').hidden = true;
      manageAccess.hidden = $('app-nav').hidden = $('home-view').hidden = $('app-view').hidden = true;
      $('boot-state').hidden = false;
    } else if (config) clearWorkspace();
    const title = element('h1', '', '工作空间暂时无法加载');
    const hint = element('p', '', error.name === 'NotAllowedError' ? error.message : location.protocol === 'file:' ? '请通过本地预览服务或 IIS 地址打开门户，不要直接双击 HTML 文件。' : `请检查应用配置后重试。${error.message}`);
    const retry = element('button', 'primary-button', '重新加载');
    retry.addEventListener('click', () => retain ? refreshRegistry() : location.reload());
    $('boot-state').replaceChildren(title, hint, retry);
  } finally {
    if (registryRequest?.controller.signal === signal) registryRequest = null;
  }
  return false;
}
$('retry-app').addEventListener('click', () => { const app = config.apps.find(a => a.id === current); if (app) openApp(app, { reload: true }); });
window.addEventListener('hashchange', async () => {
  if (config && (!scoped || await refreshRegistry())) navigate();
});
if (hima) {
  const account = window.planHubFrameAccount;
  account.configure(null, null, true);
  scoped = true;
  previousAccount = account.reportedAccount;
  if (!previousAccount) $('boot-state').replaceChildren(element('h1', '', '等待 HIMA 账号'));
  window.addEventListener('pagehide', event => {
    if (!event.persisted) void fetch('./api/planhub/hima', {
      method:'DELETE', keepalive:true, redirect:'error', credentials:'omit',
      headers:{'X-PlanHub-Hima-Ticket':hima.content}
    }).catch(() => {});
  });
}
if (!hima || previousAccount) void refreshRegistry();

async function resumeWorkspace() {
  if (document.hidden) {
    if (scoped) document.body.classList.add('checking-access');
    return;
  }
  const ready = waitingForSession ? await refreshRegistry() : config && (!scoped || await refreshRegistry());
  if (document.hidden) return;
  document.body.classList.remove('checking-access');
  if (ready && current === 'home') {
    void reconciliation?.refresh();
    void calendar?.refresh();
  }
}
document.addEventListener('visibilitychange', resumeWorkspace);
window.addEventListener('pageshow', event => {
  if (event.persisted && scoped) void resumeWorkspace();
});
