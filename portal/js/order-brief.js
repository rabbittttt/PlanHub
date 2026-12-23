// Relay an opaque selection only between the registered order app and its home card.
export function createOrderBrief(panel, app, {timeout, activeFrame, documentStatus, onDenied}) {
  const status = panel.querySelector('.brief-state');
  const retry = status.querySelector('button');
  let frame, timer, pending, home = false;

  function fail(code) {
    clearTimeout(timer);
    frame?.remove();
    frame = null;
    status.hidden = false;
    const denied = code === 401 || code === 403;
    status.querySelector('span').textContent = denied ? '暂无访问权限' : '暂时无法加载';
    retry.hidden = false;
    if (denied) onDenied?.(app);
  }

  function load() {
    panel.hidden = false;
    retry.hidden = true;
    status.querySelector('span').textContent = '正在加载…';
    const node = document.createElement('iframe');
    frame = node;
    node.id = 'order-brief-frame';
    node.title = '经营摘要';
    node.className = 'loading';
    node.referrerPolicy = 'same-origin';
    node.addEventListener('load', () => {
      if (frame !== node) return;
      const code = documentStatus({node, app});
      // A successful document must still signal readiness via order-brief:size.
      if (code === null || code >= 400) fail(code);
    });
    node.addEventListener('error', () => { if (frame === node) fail(); }, {once:true});
    node.src = app.url;
    timer = setTimeout(fail, timeout);
    panel.append(node);
  }

  function receive(event) {
    if (event.origin !== location.origin || !event.source) return;
    const { type, height } = event.data || {};
    if (event.source === frame?.contentWindow) {
      if (type === 'order-brief:size' && Number.isFinite(height) && height > 0) {
        clearTimeout(timer);
        frame.height = String(Math.min(Math.ceil(height), 4096));
        status.hidden = true;
        frame.classList.remove('loading');
      } else if (type === 'order-brief:open' && home && status.hidden) {
        pending = event.data;
        location.hash = '#/app/' + app.id;
      }
      return;
    }
    const active = activeFrame();
    if (type === 'order-brief:back' && active?.app.id === app.id && active.node.contentWindow === event.source) {
      location.hash = '#/home';
    }
  }

  retry.addEventListener('click', load);
  window.addEventListener('message', receive);
  return {
    navigate(current) {
      home = current === 'home';
      if (current !== app.id) pending = null;
      if (home && !frame && panel.hidden) load();
      if (frame) frame.hidden = !home;
    },
    deliver(entry) {
      if (pending && entry.app.id === app.id) {
        entry.node.contentWindow.postMessage(pending, location.origin);
        pending = null;
      }
    },
    dispose() {
      clearTimeout(timer);
      frame = pending = null;
      retry.removeEventListener('click', load);
      window.removeEventListener('message', receive);
    }
  };
}
