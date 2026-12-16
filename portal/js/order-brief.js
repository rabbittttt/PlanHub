// Relay an opaque selection only between the registered order app and its home card.
export function createOrderBrief(panel, app, timeout, activeFrame) {
  const status = panel.querySelector('.brief-state');
  const retry = status.querySelector('button');
  let frame, timer, pending, home = false;

  function fail() {
    clearTimeout(timer);
    frame?.remove();
    frame = null;
    status.hidden = false;
    status.querySelector('span').textContent = '暂时无法加载';
    retry.hidden = false;
  }

  function load() {
    panel.hidden = false;
    retry.hidden = true;
    status.querySelector('span').textContent = '正在加载…';
    frame = document.createElement('iframe');
    frame.id = 'order-brief-frame';
    frame.title = '经营摘要';
    frame.className = 'loading';
    frame.src = app.url;
    frame.addEventListener('error', fail, { once: true });
    timer = setTimeout(fail, timeout);
    panel.append(frame);
  }

  function receive(event) {
    if (event.origin !== location.origin || !frame || !event.source) return;
    const { type, height } = event.data || {};
    if (event.source === frame.contentWindow) {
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
      window.removeEventListener('message', receive);
    }
  };
}
