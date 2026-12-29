"""Browser regression: run with python -B -m unittest discover -s tests -p test_app_navigation.py.

Requires Playwright and local Edge. All business pages are disposable HTTP fixtures.
"""
import json
import io
import os
import subprocess
import tempfile
import threading
import unittest
from collections import Counter
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

try:
    from playwright.sync_api import sync_playwright
except ImportError:
    sync_playwright = None

ROOT = Path(__file__).resolve().parents[1]
WORKSPACE_SCALE = 0.9


@unittest.skipUnless(sync_playwright, 'Playwright is required for browser regression')
class AppNavigationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(channel='msedge', headless=True)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()

    def setUp(self):
        self.counts = Counter()
        self.status = {}
        self.delays = {}
        self.json_responses = {}
        self.local_preview = False
        self.reconcile_headers = {}
        owner = self
        self.config = {'platform': {'name': 'Fixture portal', 'defaultApp': 'home', 'canAccessHome': True, 'loadTimeoutMs': 1000},
                  'groups': [{'id': 'test', 'name': 'Fixture apps', 'apps': [
                      {'id': name, 'name': name, 'url': f'/{name}/', 'enabled': True,
                       'description': f'Introduction for {name}',
                       'status': 'pending' if name == 'pending' else 'ready'}
                      for name in ('alpha', 'beta', 'pending')]}]}

        class Handler(SimpleHTTPRequestHandler):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, directory=str(ROOT / 'portal'), **kwargs)

            def log_message(self, *_):
                pass

            def do_HEAD(self):
                self.respond(head=True)

            def do_GET(self):
                self.respond(head=False)

            def respond(self, head=False):
                path = urlsplit(self.path).path
                method = 'HEAD' if head else 'GET'
                owner.counts[method, path] += 1
                if '/api/reconcile' in path:
                    owner.reconcile_headers[path] = self.headers.get('Sop-Frame-Identity')
                gate = owner.delays.get((method, path))
                if gate:
                    gate.wait(3)
                if path == '/config/apps.json':
                    body = json.dumps(owner.config).encode()
                    kind = 'application/json'
                elif path in owner.json_responses:
                    body = json.dumps(owner.json_responses[path]).encode()
                    kind = 'application/json'
                elif path.startswith(('/alpha/', '/beta/', '/pending/', '/escaped/', '/sop/', '/vehicle-config/')):
                    body = (f'<!doctype html><title>{path}</title><input aria-label="draft">'
                            '<a href="details/">Details</a><a href="/escaped/">Leave</a>'
                            '<script>window.instance=crypto.randomUUID()</script>').encode()
                    kind = 'text/html'
                else:
                    return super().do_HEAD() if head else super().do_GET()
                self.send_response(owner.status.get((method, path), owner.status.get(path, 200)))
                self.send_header('Content-Type', kind)
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Cache-Control', 'no-store')
                if path == '/config/apps.json' and getattr(owner, 'verified', None):
                    self.send_header('PlanHub-Account', owner.verified)
                if path == '/config/apps.json' and owner.local_preview:
                    self.send_header('PlanHub-Local-Preview', '1')
                self.end_headers()
                if not head:
                    try:
                        self.wfile.write(body)
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                        pass

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.origin = f'http://127.0.0.1:{self.server.server_port}'
        self.page = self.browser.new_page(viewport={'width': 1440, 'height': 960})
        self.errors = []
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))
        self.page.goto(self.origin + '/#/home')
        self.page.wait_for_selector('#app-nav a')

    def tearDown(self):
        for gate in self.delays.values():
            gate.set()
        self.page.close()
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(timeout=5)
        self.assertEqual(self.errors, [])

    def navigate(self, app, ready=True):
        self.page.evaluate('(id)=>location.hash=id==="home"?"/home":"/app/"+id', app)
        if ready and app != 'home':
            self.page.wait_for_function('''id => document.querySelector('#app-frame')?.dataset.app === id
                && document.querySelector('#frame-overlay').hidden''', arg=app, polling='raf')
        elif app == 'home':
            self.page.wait_for_selector('#home-view', state='visible')

    def frame(self):
        return self.page.locator('#app-frame').element_handle().content_frame()

    def test_hima_message_only_can_save_and_switch_without_windows_or_cookies(self):
        self.exercise_hima_frame(no_referrer=False)

    def test_hima_https_parent_without_referrer_can_save_and_switch(self):
        self.exercise_hima_frame(no_referrer=True)

    def exercise_hima_frame(self, no_referrer):
        page = self.page
        page.set_default_timeout(8000)
        parent = self.origin.replace('127.0.0.1', 'localhost')
        command = ['node', str(ROOT / 'tests/hima-preview-fixture.mjs')]
        if no_referrer:
            # Local synthetic HTTPS page. Only this disposable browser context
            # may connect from the intercepted test origin to the loopback server.
            parent = 'https://localhost'
            page.context.grant_permissions(['local-network-access'], origin=parent)
            page.route(parent + '/**', lambda r: r.fulfill(content_type='text/html', body='<!doctype html><body></body>'))
        with tempfile.TemporaryDirectory() as root, subprocess.Popen(
            command + [root] + ([] if no_referrer else [parent]),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
        ) as server:
            origin = server.stdout.readline().strip()
            self.assertTrue(origin.startswith('http://127.0.0.1:'))
            page.goto(parent + '/alpha/')
            logins = []
            page.on('request', lambda req: logins.append(req.url) if 'x-planhub-login' in req.headers else None)
            page.evaluate("""([origin, noReferrer]) => {
                const frame = document.createElement('iframe');
                frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0';
                if (noReferrer) frame.referrerPolicy = 'no-referrer';
                frame.src = origin + '/#/home';
                document.body.replaceChildren(frame);
            }""", [origin, no_referrer])
            frame = page.locator('iframe').element_handle().content_frame()

            def send(account, role):
                page.evaluate("""([account, role, target]) => document.querySelector('iframe').contentWindow
                    .postMessage({account, roleCode:role, roleName:role ? '管理员' : '成员'}, target)""",
                              [account, role, origin])

            frame.get_by_text('等待 HIMA 账号').wait_for()
            if no_referrer:
                self.assertEqual(frame.evaluate('document.referrer'), '')
            send(r'TEST\OWNER', 0)
            manage = frame.locator('#access-manage')
            manage.wait_for()
            expired = []
            page.on('response', lambda response: expired.append(response.status)
                    if response.headers.get('planhub-session') == 'hima-expired' else None)
            server.stdin.write('sleep\n')
            server.stdin.flush()
            self.assertEqual(server.stdout.readline().strip(), 'awake')
            with page.expect_response(lambda r: r.url.endswith('/config/apps.json') and r.status == 200, timeout=5000):
                frame.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            self.assertEqual(expired, [403])
            manage.click()
            dialog = frame.get_by_role('dialog', name='权限管理')
            search = dialog.get_by_role('searchbox')
            search.fill('bad account')
            dialog.get_by_role('button', name='添加账号').click()
            self.assertEqual(search.get_attribute('aria-invalid'), 'true')
            self.assertTrue(dialog.get_by_text('账号格式无效', exact=False).is_visible())
            search.fill('member')
            search.press('Enter')
            self.assertEqual(frame.locator('#access-members button:visible').count(), 0)
            dialog.get_by_role('button', name='添加账号').click()
            self.assertIsNone(search.get_attribute('aria-invalid'))
            frame.locator('#access-all').check()
            for width, height in [(1440, 900), (390, 844)]:
                page.set_viewport_size({'width':width, 'height':height})
                self.assertTrue(dialog.evaluate('el => el.scrollWidth <= el.clientWidth'))
            frame.locator('#access-save').click()
            dialog.wait_for(state='hidden')
            frame.locator('#app-nav a[data-app="vehicle-config"]').click()
            for employee, admin in [('owner', '1'), ('member', '0')]:
                if employee == 'member':
                    send('member@example.test', 1)
                    manage.wait_for(state='hidden')
                frame.frame_locator('#app-frame').locator(f'html[data-employee="{employee}"]').wait_for(state='attached')
                child = frame.locator('#app-frame').element_handle().content_frame()
                saved = child.evaluate("fetch('./save', {method:'POST'}).then(response => response.json())")
                self.assertEqual(saved, {'actor': employee, 'admin': admin})
            send('', 0)
            frame.get_by_text('已退出登录').wait_for()
            self.assertEqual(frame.locator('#app-frame').count(), 0)
            self.assertEqual(logins, [])
            self.assertFalse(page.context.cookies(origin))
            page.goto('about:blank')

    def test_embedded_admin_reuses_verified_account_and_saves_without_windows_login(self):
        self.verified = 'owner'
        self.config['platform'].update(accessScope='verified-owner', canManageAccess=True)
        self.config['groups'].clear()
        requests, writes = [], []
        state = dict(revision='first', admins=['owner'], members=[],
                     apps=[dict(id='alpha', name='Alpha')])

        def registry(route):
            requests.append(route.request.headers)
            route.continue_()

        def access(route):
            if route.request.method == 'PUT':
                writes.append(route.request.post_data_json)
                state.update(revision='second', members=writes[-1]['members'])
            route.fulfill(json=state)

        page = self.page
        page.set_default_timeout(6000)
        page.route('**/config/apps.json', registry)
        page.route('**/api/planhub/access', access)
        # Real loopback document, distinct origin from the portal in its iframe.
        page.goto(self.origin.replace('127.0.0.1', 'localhost') + '/alpha/')
        page.evaluate('''url => {
            const frame = document.createElement('iframe');
            frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0';
            frame.src = url;
            document.body.replaceChildren(frame);
        }''', self.origin + '/#/home')
        frame = page.locator('iframe').element_handle().content_frame()

        def send(account):
            page.evaluate('''([account, origin]) => document.querySelector("iframe").contentWindow.postMessage(
                {account, roleCode: 0, roleName: '普通成员'}, origin)''', [account, self.origin])

        frame.get_by_text('等待匹配的门户账号').wait_for()
        manage = frame.get_by_role('button', name='权限管理')
        self.assertTrue(manage.is_hidden())
        send('owner')
        manage.wait_for()
        dialog = frame.get_by_role('dialog', name='权限管理')
        search = dialog.get_by_role('searchbox')
        for width, height in [(1440, 900), (390, 844)]:
            page.set_viewport_size({'width': width, 'height': height})
            manage.click()
            search.wait_for()
            self.assertTrue(dialog.evaluate('el => el.scrollWidth <= el.clientWidth'))
            if width == 1440:
                search.fill('employee')
                dialog.get_by_role('button', name='添加账号').click()
                dialog.get_by_label('Alpha').check()
                frame.locator('#access-save').click()
                dialog.wait_for(state='hidden')
                self.assertEqual(writes[0]['members'], [{'account': 'employee', 'apps': ['alpha']}])
        send('')
        frame.get_by_text('已退出登录').wait_for()
        self.assertTrue(dialog.is_hidden())
        self.assertTrue(manage.is_hidden())
        self.assertTrue(requests)
        for headers in requests:
            self.assertNotIn('x-planhub-login', headers)
            self.assertNotIn('x-planhub-display', headers)
            self.assertNotIn('x-planhub-frame', headers)

    def test_embedded_session_expiry_and_retry_never_request_windows_login(self):
        self.config['platform'].update(accessScope='owner', canManageAccess=True)
        requests = []
        verified = False

        def registry(route):
            requests.append(route.request.headers)
            if verified:
                return route.fulfill(json=self.config, headers={'PlanHub-Account': 'owner'})
            route.fulfill(status=401, headers={'PlanHub-Session': 'required'})

        page = self.page
        page.set_default_timeout(6000)
        page.goto(self.origin + '/alpha/')
        page.route('**/config/apps.json', registry)
        page.evaluate("""() => {
            const frame = document.createElement('iframe');
            frame.id = 'embedded';
            frame.style.cssText = 'position:fixed;inset:0;border:0;width:100%;height:100%';
            frame.src = '/#/home';
            document.body.replaceChildren(frame);
        }""")
        frame = page.locator('#embedded').element_handle().content_frame()
        retry = frame.get_by_role('button', name='重新加载')
        retry.wait_for()
        page.evaluate("""() => document.querySelector('iframe').contentWindow.postMessage(
            {account:'owner', roleCode:'admin', roleName:'管理员'}, location.origin)""")
        retry.click()
        frame.get_by_text('工作台未收到服务端登录信息').wait_for()
        self.assertTrue(frame.locator('#access-manage').is_hidden())
        self.assertEqual(frame.locator('#app-nav a').count(), 0)
        verified = True
        frame.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        frame.locator('#access-manage').wait_for()
        verified = False
        frame.evaluate("location.hash = '#/app/alpha'")
        retry.wait_for()
        self.assertTrue(frame.locator('#access-manage').is_hidden())
        self.assertEqual(frame.locator('#app-nav a').count(), 0)
        self.assertGreaterEqual(len(requests), 4)
        for headers in requests:
            self.assertNotIn('x-planhub-login', headers)
            self.assertNotIn('x-planhub-display', headers)

    def test_direct_window_still_uses_windows_when_fetch_metadata_is_missing(self):
        # The HTTP gateway cannot classify a navigation without Fetch Metadata.
        # Even if it sent the bootstrap slot, a top-level page must ignore it.
        requests = []
        page = self.page
        shell = (ROOT / 'portal/index.html').read_text(encoding='utf-8')
        shell = shell.replace('<!--planhub-hima-->', '<meta name="planhub-hima" content="unused">')
        page.route(self.origin + '/index.html', lambda route: route.fulfill(content_type='text/html', body=shell))
        page.on('request', lambda req: requests.append(req) if
                urlsplit(req.url).path in ['/config/apps.json', '/api/planhub/hima'] else None)
        page.goto(self.origin + '/index.html')
        page.wait_for_selector('#app-nav a')
        self.assertEqual([urlsplit(req.url).path for req in requests], ['/config/apps.json'])
        self.assertEqual(requests[0].headers.get('x-planhub-login'), 'windows')

    def test_direct_employee_reaches_children_without_a_parent_message(self):
        self.verified = 'employee7'
        self.config['platform'].update(accessScope='c'*64, canManageAccess=True)
        apps = self.config['groups'][0]['apps']
        for name in ('sop', 'vehicle-config'):
            apps.append(dict(apps[0], id=name, name=name, url=f'/{name}/'))
        self.page.add_init_script("""window.addEventListener('message', e => {
            if (e.source === parent && e.origin === location.origin) window.employee = e.data.account;
        });""")
        with self.page.expect_request('**/config/apps.json') as request:
            self.page.reload()
        self.assertEqual(request.value.headers.get('x-planhub-login'), 'windows')
        self.page.wait_for_selector('#access-manage')
        for name in ('sop', 'vehicle-config'):
            self.navigate(name)
            self.frame().wait_for_function("window.employee === 'employee7'")

    def test_embedded_preview_requires_matching_employee_and_refreshes_on_switch(self):
        self.verified = 'owner'
        self.config['platform'].update(accessScope='a'*64, canManageAccess=True)
        self.page.evaluate('''() => {
            const frame=document.createElement('iframe');
            frame.id='nested';
            frame.src='/#/home';
            document.body.append(frame);
        }''')
        frame = self.page.locator('#nested').element_handle().content_frame()
        self.page.set_default_timeout(5000)
        button = frame.locator('#access-manage')
        frame.get_by_text('等待匹配的门户账号').wait_for()
        self.assertTrue(button.is_hidden())
        def send(account):
            self.page.evaluate('''account => document.querySelector('#nested').contentWindow.postMessage(
                {account,roleCode:1,roleName:'管理员'},location.origin)''', account)
        send('DEPT\\OWNER')
        button.wait_for()
        send('member')
        frame.get_by_text('等待匹配的门户账号').wait_for()
        self.assertTrue(button.is_hidden())
        self.verified = 'member'
        self.config['platform'].update(accessScope='b'*64, canManageAccess=False)
        send('member@dept.example')
        frame.locator('#app-nav a').first.wait_for()
        self.assertTrue(button.is_hidden())
        send('')
        frame.get_by_text('已退出登录').wait_for()
        self.assertEqual(frame.locator('#app-nav a').count(), 0)

    def test_admin_can_grant_revoke_and_reload_stale_changes(self):
        page = self.page
        manage = page.locator('#access-manage')
        self.assertTrue(manage.is_hidden())
        self.config['platform'].update(accessScope='admin', canManageAccess=True, canAccessHome=False)
        self.config['groups'].clear()
        state = dict(revision='original', admins=['TEAM\\admin'], members=[],
                     apps=[dict(id='home', name='工作台首页'), dict(id='alpha', name='Alpha'), dict(id='beta', name='Beta')])
        writes = []

        def access(route):
            if route.request.method == 'PUT':
                data = route.request.post_data_json
                writes.append(data)
                if data['revision'] != state['revision']:
                    route.fulfill(status=409, json={'error': '权限清单已变化'})
                    return
                state.update(members=data['members'], revision='new')
            route.fulfill(json=state)

        page.route('**/api/planhub/access', access)
        page.reload()
        manage.wait_for()
        manage.focus()
        page.keyboard.press('Enter')
        dialog = page.get_by_role('dialog', name='权限管理')
        search = dialog.get_by_role('searchbox')
        search.wait_for()
        self.assertTrue(page.locator('#access-remove').is_disabled())
        for width, height in [(1440, 900), (390, 844)]:
            page.set_viewport_size({'width': width, 'height': height})
            self.assertTrue(dialog.evaluate('el => el.scrollWidth <= el.clientWidth'))
            self.assertLessEqual(page.locator('#access-save').bounding_box()['y'] + 40, height)
        search.fill('adm')
        search.press('Enter')
        self.assertEqual(page.locator('#access-members button').count(), 1)
        self.assertEqual(page.locator('#access-account').inner_text(), 'TEAM\\admin')
        self.assertIn('管理员', page.locator('#access-members button').inner_text())
        self.assertTrue(page.locator('#access-role-reason').is_visible())
        search.fill('team\\user')
        dialog.get_by_role('button', name='添加账号').click()
        page.locator('#access-all').check()
        dialog.get_by_label('Beta').uncheck()
        page.locator('#access-save').click()
        dialog.wait_for(state='hidden')
        self.assertEqual(writes, [{'revision': 'original', 'members': [
            {'account': 'team\\user', 'apps': ['home', 'alpha']}]}])
        manage.click()
        search.fill('USER')
        self.assertTrue(dialog.get_by_label('工作台首页').is_checked())
        self.assertTrue(dialog.get_by_label('Alpha').is_checked())
        page.locator('#access-remove').click()
        state['revision'] = 'edited-elsewhere'
        page.locator('#access-save').click()
        page.locator('#access-reload').wait_for()
        self.assertTrue(page.locator('#access-save').is_disabled())
        self.assertEqual(len(state['members']), 1)
        page.locator('#access-reload').click()
        dialog.get_by_role('button', name='team\\user').click()
        page.locator('#access-remove').click()
        page.locator('#access-save').click()
        dialog.wait_for(state='hidden')
        self.assertEqual(state['members'], [])
        manage.click()
        search.wait_for()
        self.config['platform'].update(accessScope='member', canManageAccess=False)
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        manage.wait_for(state='hidden')
        self.assertTrue(dialog.is_hidden())
        self.assertEqual(page.locator('#access-members button').count(), 0)

    def test_admin_role_is_independent_of_app_selection(self):
        page = self.page
        self.config['platform'].update(accessScope='admin', canManageAccess=True)
        self.config['groups'].clear()
        state = dict(revision='initial', admins=['owner'], members=[{'account':'owner','apps':['alpha']}],
                     apps=[dict(id='alpha', name='Alpha'), dict(id='beta', name='Beta')])
        writes = []

        def access(route):
            if route.request.method == 'PUT':
                data = route.request.post_data_json
                writes.append(data)
                state.update(data)
                state['revision'] += 'x'
            route.fulfill(json=state)

        page.route('**/api/planhub/access', access)
        page.reload()
        manage = page.locator('#access-manage')
        dialog = page.get_by_role('dialog', name='权限管理')
        role = dialog.get_by_role('checkbox', name='工作台管理员')
        search = dialog.get_by_role('searchbox')
        for width in (1440, 390):
            page.set_viewport_size(dict(width=width,height=844))
            manage.click()
            role.wait_for()
            self.assertTrue(role.is_checked() and role.is_disabled())
            search.fill('reviewer')
            dialog.get_by_role('button', name='添加账号').click()
            dialog.get_by_label('全选').check()
            self.assertFalse(role.is_checked())
            dialog.get_by_label('全选').uncheck()
            role.focus()
            page.keyboard.press('Space')
            self.assertTrue(role.is_checked())
            self.assertEqual(page.locator('#access-apps input:checked').count(), 0)
            self.assertTrue(dialog.evaluate('el => el.scrollWidth <= el.clientWidth'))
            self.assertTrue(dialog.get_by_role('button', name='reviewer').locator('small').is_visible())
            page.locator('#access-save').click()
            dialog.wait_for(state='hidden')
            self.assertEqual(set(writes[-1]['admins']), {'owner','reviewer'})
            self.assertEqual(writes[-1]['members'], [{'account':'owner','apps':['alpha']}])
            manage.click()
            dialog.get_by_role('button', name='reviewer').click()
            self.assertTrue(role.is_checked())
            role.uncheck()
            page.locator('#access-cancel').click()
            manage.click()
            dialog.get_by_role('button', name='reviewer').click()
            self.assertTrue(role.is_checked())
            role.uncheck()
            page.locator('#access-save').click()
            dialog.wait_for(state='hidden')
            self.assertEqual(writes[-1]['admins'], ['owner'])
            self.assertEqual(len(writes) % 2, 0)

    def test_home_lists_enabled_apps_and_opens_ready_apps_from_the_keyboard(self):
        apps = self.config['groups'][0]['apps']
        apps.extend([
            dict(apps[0], id='paused', name='Paused', status='maintenance', url='/paused/'),
            dict(apps[0], id='hidden', name='Hidden', enabled=False, url='/hidden/'),
        ])
        apps[1]['order'] = 1
        self.page.reload()
        home = self.page.locator('#home-view')
        home.wait_for(state='visible')
        self.assertEqual(home.get_by_role('heading', level=1).inner_text(), self.config['platform']['name'])
        self.assertEqual(home.get_by_role('heading', level=2).all_inner_texts(), ['异常对账', '订单日历', '应用入口'])
        self.assertIn('SOP管理暂不可用', home.get_by_role('region', name='异常对账').inner_text())
        directory = home.get_by_role('navigation', name='应用入口')
        items = directory.get_by_role('listitem')
        self.assertEqual(items.all_inner_texts(),
                         ['beta', 'alpha', 'pending · 待接入', 'Paused · 维护中'])
        links = directory.get_by_role('link')
        self.assertEqual([item.get_attribute('href') for item in links.all()], ['#/app/beta', '#/app/alpha'])
        for link in links.all():
            self.assertTrue(link.locator('svg[aria-hidden="true"]').is_visible())
        calendar = home.get_by_role('region', name='订单日历')
        for width, height in ((1440, 960), (390, 844)):
            with self.subTest(width=width):
                self.page.set_viewport_size({'width': width, 'height': height})
                calendar_bounds = calendar.bounding_box()
                self.assertGreaterEqual(directory.bounding_box()['y'], calendar_bounds['y'] + calendar_bounds['height'])
                self.assertLessEqual(self.page.evaluate('document.documentElement.scrollWidth'), width)
        first, second, third = [items.nth(i).bounding_box() for i in range(3)]
        self.assertAlmostEqual(first['y'], second['y'], delta=1)
        self.assertGreater(second['x'], first['x'])
        self.assertAlmostEqual(third['x'], first['x'], delta=1)
        self.assertGreaterEqual(third['y'], first['y'] + first['height'])
        links.first.focus()
        self.page.keyboard.press('Enter')
        self.page.wait_for_url('**/#/app/beta')
        self.page.wait_for_selector('#frame-overlay', state='hidden')
        self.assertEqual(self.page.locator('iframe:visible').get_attribute('data-app'), 'beta')

    def register_reconciliation(self):
        self.config['groups'][0]['apps'].append({
            'id': 'sop', 'name': 'SOP管理', 'url': '/custom-sop/', 'enabled': True, 'status': 'ready',
        })
        self.local_preview = True
        return '/custom-sop/api/reconcile/weekly/latest'

    def test_home_reconciliation_compacts_only_consecutive_months(self):
        detail = self.register_reconciliation()
        months = ['2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05']
        self.json_responses[detail] = {
            'week_of': '2026-12-07', 'months': months, 'result': {'groups': [], 'issues': []}}
        self.page.reload()
        panel = self.page.locator('#reconciliation-panel')
        batch = panel.locator('.reconciliation-batch')
        panel.get_by_text('本期暂无业务风险', exact=True).wait_for()
        self.assertEqual(batch.locator('time').get_attribute('datetime'), '2026-12-07')
        self.assertEqual(batch.locator('span span').all_inner_texts(), ['2026-12 至 2027-05'])
        for width in (1600, 390, 320):
            self.page.set_viewport_size({'width': width, 'height': 844})
            self.assertTrue(panel.evaluate('el => el.scrollWidth <= el.clientWidth'))
            status = panel.locator('[role=status]').bounding_box()
            position = batch.bounding_box()
            if width == 1600:
                self.assertGreater(position['x'], status['x'] + status['width'])
                self.assertLess(position['y'], status['y'] + status['height'])
            else:
                self.assertGreaterEqual(position['y'], status['y'] + status['height'])

        months[:] = ['2027-03', '2027-01', '2026-12', '2027-01', '2027-04', '2027-07']
        self.page.reload()
        panel.get_by_text('本期暂无业务风险', exact=True).wait_for()
        self.assertEqual(batch.locator('span span').all_inner_texts(),
                         ['2026-12 至 2027-01', '2027-03 至 2027-04', '2027-07'])
        self.assertTrue(panel.evaluate('el => el.scrollWidth <= el.clientWidth'))

    def test_reconciliation_brand_type_filters(self):
        path = self.register_reconciliation()
        self.json_responses[path] = {'week_of': '2026-12-07', 'months': ['2026-12'], 'result': {
            'groups': [{'key': 'a', 'model': '智界 R7', 'period': '2026-12'},
                       {'key': 'b', 'model': '享界 S9', 'period': '2026-12'}],
            'issues': [
                dict(category='risk', type='sop_weekly_missing', title='智界 · SOP计划',
                     detail='本周计划未维护', severity='error'),
                dict(category='risk', type='supply_gap', group_key='a', title='供应缺口',
                     detail='供应计划低于需求', severity='warning'),
                dict(category='risk', type='supply_gap', group_key='b', title='供应缺口',
                     detail='供应计划需核对', severity='error'),
                dict(category='risk', type='new', title='新增指标', detail='未分类记录')
            ]}}
        self.page.reload()
        panel = self.page.locator('#reconciliation-panel')
        brand = panel.get_by_label('品牌', exact=True)
        kind = panel.get_by_label('异常类型', exact=True)
        panel.get_by_text('4 项业务风险').wait_for()
        brand.select_option(label='智界')
        self.assertEqual(panel.locator('li').count(), 2)
        kind.select_option(label='供应缺口')
        self.assertIn('供应计划低于需求', panel.inner_text())
        self.assertEqual(panel.locator('li').count(), 1)
        brand.select_option(label='未标明品牌')
        self.assertIn('新增指标', panel.inner_text())
        brand.select_option(label='全部品牌')
        self.assertEqual(panel.locator('li').count(), 3)

    def test_standalone_retries_registry_once_after_wake(self):
        self.config['platform']['accessScope'] = 'unchanged'
        self.page.reload()
        self.page.locator('#home-title').wait_for()
        calls = []
        def wake(route):
            calls.append(route.request.url)
            if len(calls) == 1:
                route.fulfill(status=403)
            else:
                route.continue_()
        self.page.route('**/config/apps.json', wake)
        with self.page.expect_response(lambda r: r.url.endswith('/config/apps.json') and r.status == 200, timeout=5000):
            self.page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        self.assertEqual(len(calls), 2)
        self.assertTrue(self.page.locator('#home-title').is_visible())

    def test_standalone_shows_retry_hint_on_401(self):
        self.status['/config/apps.json'] = 401
        self.page.reload()
        boot = self.page.locator('#boot-state')
        boot.get_by_text('Windows 登录未通过或已取消，请点击“重新加载”或刷新页面重新输入账号密码。').wait_for()
        del self.status['/config/apps.json']
        boot.get_by_role('button', name='重新加载').click()
        self.page.locator('#home-title').wait_for()
        self.assertTrue(self.page.locator('#app-nav a').first.is_visible())

    def test_home_reconciliation_displays_latest_issues_in_source_order(self):
        detail = self.register_reconciliation()
        key = 'sample-group'
        issues = [
            {'id': f'issue-{i}', 'type': 'supply_gap', 'severity': 'warning' if i == 0 else 'error',
             'title': f'核对项{i}', 'detail': f'核对详情{i}', 'group_key': key if i else None}
            for i in range(4)
        ]
        excluded = [
            {'type': 'supply_gap', 'category': 'quality', 'title': '范围异常', 'detail': '甲'},
            {'category': 'missing', 'title': '待补数据', 'detail': '乙'},
            {'type': 'source_conflict', 'title': '来源冲突', 'detail': '丙'},
        ]
        issues[:0] = excluded
        self.json_responses[detail] = {'week_of': '2026-12-07', 'months': ['2026-12', '2027-02'], 'result': {
            'groups': [{'key': key, 'model': '测试车型', 'period': '2026-12'}], 'issues': issues,
        }}
        self.page.reload()
        panel = self.page.get_by_role('region', name='异常对账')
        panel.get_by_text('核对项0', exact=True).wait_for()
        self.assertIn('2026-12-07 周报', panel.inner_text())
        self.assertIn('对账月份 2026-12、2027-02', panel.inner_text())
        self.assertNotIn('2027-01', panel.inner_text())
        self.assertIn('测试车型', panel.inner_text())
        self.assertIn('2026-12', panel.inner_text())
        visible = panel.inner_text()
        self.assertIn('4 项业务风险', visible)
        self.assertLess(visible.index('核对项0'), visible.index('核对项1'))
        self.assertLess(visible.index('核对项1'), visible.index('核对项2'))
        self.assertNotIn('核对项3', panel.inner_text())
        self.assertEqual(panel.locator('[role="status"]').get_attribute('data-tone'), 'warn')
        self.assertTrue(panel.locator('.reconciliation-link').is_visible())
        self.assertEqual(panel.locator('.reconciliation-link').get_attribute('href'), '#/app/sop')
        self.assertEqual(panel.locator('#reconciliation-issues li').nth(0).get_attribute('data-severity'), 'warning')
        self.assertEqual(panel.locator('#reconciliation-issues li').nth(1).get_attribute('data-severity'), 'error')
        self.assertEqual(panel.locator('#reconciliation-issues li').nth(0).locator('.issue-badge').inner_text(), '警告')
        self.assertEqual(panel.locator('#reconciliation-issues li').nth(1).locator('.issue-badge').inner_text(), '异常')
        for width, height in ((1440, 960), (390, 844)):
            self.page.set_viewport_size({'width': width, 'height': height})
            bounds = panel.bounding_box()
            self.assertGreaterEqual(self.page.locator('#workbench-calendar').bounding_box()['y'], bounds['y'] + bounds['height'])
            self.assertLessEqual(self.page.evaluate('document.documentElement.scrollWidth'), width)
        toggle = panel.locator('button[aria-expanded]')
        toggle.click()
        panel.get_by_text('核对详情3', exact=True).wait_for()
        self.assertEqual(toggle.get_attribute('aria-expanded'), 'true')
        toggle.click()
        self.assertNotIn('核对详情3', panel.inner_text())
        identity = json.loads(unquote(self.reconcile_headers[detail]))
        self.assertEqual(identity['account'], 'local-debug')
        self.assertEqual(self.counts['GET', '/custom-sop/api/reconcile'], 0)

        issues[:] = excluded
        self.page.reload()
        panel.get_by_text('本期暂无业务风险', exact=True).wait_for()
        self.assertEqual(panel.locator('li').count(), 0)
        self.assertTrue(toggle.is_hidden())
        self.assertTrue(panel.locator('.reconciliation-link').is_hidden())

    def test_home_reconciliation_weekly_refresh_and_navigation(self):
        path = self.register_reconciliation()
        risks = [{"category": "risk", "severity": "error", "title": "其他风险", "detail": "原始核对项"}]
        self.json_responses[path] = {"week_of": "2026-11-20", "months": ["2026-11"],
                                     "result": {"groups": [], "issues": risks}}
        self.page.clock.install()
        self.page.reload()
        panel = self.page.locator('#reconciliation-panel')
        panel.get_by_text('其他风险', exact=True).wait_for()
        risks.insert(0, {"category":"risk", "severity":"error", "title":"智界 · SOP计划",
                         "detail":"智界计划代表本周未维护"})
        self.page.clock.fast_forward(15100)
        panel.get_by_text('智界计划代表本周未维护').wait_for()
        self.assertEqual(panel.locator('strong').first.inner_text(), '智界 · SOP计划')
        for width in (1440, 390):
            self.page.set_viewport_size({"width":width,"height":850})
            self.assertTrue(panel.evaluate("el => el.scrollWidth <= el.clientWidth"))
        risks.pop(0)
        self.page.clock.fast_forward(15100)
        panel.get_by_text('智界计划代表本周未维护').wait_for(state='detached')
        self.assertIn('其他风险', panel.inner_text())
        self.page.evaluate("location.hash='/app/alpha'")
        panel.wait_for(state='hidden')
        reads = self.counts['GET', path]
        self.page.clock.fast_forward(31000)
        self.assertEqual(self.counts['GET', path], reads)

    def test_reconciliation_backs_off_during_outage_and_resumes_normal_polling(self):
        detail = self.register_reconciliation()
        self.page.clock.install()
        self.status[detail] = 503
        self.page.reload()
        self.page.get_by_text('暂时无法读取核对结果').wait_for()
        self.page.clock.fast_forward(16000)
        self.assertEqual(self.counts['GET', detail], 1)
        self.json_responses[detail] = None
        self.status[detail] = 200
        self.page.clock.fast_forward(14500)
        self.page.get_by_text('暂无对账周报', exact=False).wait_for()
        self.assertEqual(self.counts['GET', detail], 2)
        with self.page.expect_response(lambda response: response.url.split('?', 1)[0].endswith(detail), timeout=5000):
            self.page.clock.fast_forward(15500)
        self.assertEqual(self.counts['GET', detail], 3)

    def test_home_reconciliation_distinguishes_empty_and_failed_results(self):
        detail = self.register_reconciliation()
        self.json_responses[detail] = {'week_of': '2026-12-07', 'months': ['2026-12', '2027-02'], 'result': {'groups': [], 'issues': []}}
        self.status[detail] = 503
        self.page.reload()
        panel = self.page.get_by_role('region', name='异常对账')
        panel.get_by_text('暂时无法读取核对结果', exact=False).wait_for()
        self.assertEqual(panel.locator('[role="status"]').get_attribute('data-tone'), 'error')
        self.assertNotIn('本期暂无业务风险', panel.inner_text())
        self.assertTrue(self.page.locator('#workbench-calendar').is_visible())
        self.status[detail] = 200
        panel.get_by_role('button', name='重试').click()
        panel.get_by_text('本期暂无业务风险', exact=False).wait_for()
        self.assertEqual(panel.locator('[role="status"]').get_attribute('data-tone'), 'ok')
        self.assertTrue(panel.locator('.reconciliation-link').is_hidden())
        # Same-account background refresh keeps the panel stable without clearing.
        self.json_responses[detail] = {
            'week_of': '2026-12-07', 'months': ['2026-12'],
            'result': {'groups': [], 'issues': [
                {'id': 'bg-1', 'category': 'risk', 'severity': 'warning', 'title': '后台核对项', 'detail': '详情'}
            ]}
        }
        self.page.evaluate("() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); }")
        panel.get_by_text('后台核对项', exact=True).wait_for()
        self.assertEqual(panel.locator('[role="status"]').get_attribute('data-tone'), 'warn')
        self.json_responses[detail] = {'week_of': '2026-12-07', 'months': [], 'result': {'groups': [], 'issues': []}}
        self.navigate('alpha')
        self.navigate('home')
        panel.get_by_text('本期暂无对账月份').wait_for()
        self.assertEqual(panel.locator('.reconciliation-batch').inner_text(), '2026-12-07 周报')
        self.json_responses[detail] = None
        self.navigate('alpha')
        self.navigate('home')
        panel.get_by_text('暂无对账周报', exact=False).wait_for()
        self.assertNotIn('本期暂无业务风险', panel.inner_text())

    def test_same_account_failed_refresh_marks_previous_report_and_clears_on_retry(self):
        detail = self.register_reconciliation()
        issue = {'title': '新核对项', 'detail': '原始说明', 'type': 'new_rule', 'category': 'risk', 'group_key': 'missing'}
        self.json_responses[detail] = {'week_of': '2026-12-07', 'months': ['2026-12'],
                                       'result': {'groups': [], 'issues': [issue]}}
        self.page.reload()
        panel = self.page.locator('#reconciliation-panel')
        panel.get_by_text('新核对项', exact=True).wait_for()
        self.status[detail] = 503
        self.page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        panel.get_by_text('更新失败，显示', exact=False).wait_for()
        self.assertIn('新核对项', panel.inner_text())
        self.assertIn('2026-12-07 周报', panel.inner_text())
        self.assertRegex(panel.inner_text(), r'\d\d:\d\d 读取的结果')
        self.status[detail] = 200
        self.json_responses[detail]['result']['issues'] = [{}]
        with self.page.expect_response(lambda r: r.url.endswith(detail + '?home=1')):
            panel.get_by_role('button', name='重试').click()
        panel.get_by_role('button', name='重试').wait_for()
        self.assertIn('更新失败', panel.inner_text())
        self.assertNotIn('本期暂无业务风险', panel.inner_text())
        self.json_responses[detail]['result']['issues'] = []
        panel.get_by_role('button', name='重试').click()
        panel.get_by_text('本期暂无业务风险', exact=True).wait_for()
        self.assertNotIn('新核对项', panel.inner_text())
        self.assertNotIn('更新失败', panel.inner_text())

    def test_home_reconciliation_discards_results_after_account_changes(self):
        detail = self.register_reconciliation()
        self.local_preview = False
        self.json_responses[detail] = {'week_of': '2026-12-07', 'months': ['2026-12'], 'result': {'groups': [], 'issues': []}}
        self.page.goto(self.origin + '/alpha/')
        self.page.evaluate("""() => {
            const frame = document.createElement('iframe');
            frame.id = 'portal';
            frame.src = '/#/home';
            document.body.append(frame);
        }""")
        workbench = self.page.locator('#portal').element_handle().content_frame()
        panel = workbench.get_by_role('region', name='异常对账')
        panel.get_by_text('等待门户账号', exact=False).wait_for()
        self.assertEqual(self.counts['GET', detail], 0)
        send = """account => document.querySelector('#portal').contentWindow.postMessage(
            {account, roleCode: 1, roleName: '计划员'}, location.origin)"""
        self.page.evaluate(send, 'account-a')
        panel.get_by_text('本期暂无业务风险', exact=False).wait_for()
        self.assertEqual(json.loads(unquote(self.reconcile_headers[detail]))['account'], 'account-a')
        self.status[detail] = 503
        self.page.evaluate(send, 'account-b')
        panel.get_by_text('暂时无法读取核对结果', exact=True).wait_for()
        self.assertNotIn('2026-12-07 周报', panel.inner_text())
        self.assertNotIn('读取的结果', panel.inner_text())
        self.status[detail] = 200
        gate = self.delays['GET', detail] = threading.Event()
        with self.page.expect_request(lambda request: request.url.endswith(detail + '?home=1')):
            self.page.evaluate(send, 'account-c')
        self.page.evaluate(send, '')
        panel.get_by_text('等待门户账号', exact=False).wait_for()
        gate.set()
        self.assertNotIn('本期暂无业务风险', panel.inner_text())
        self.assertNotIn('2026-12-07 周报', panel.inner_text())

    def test_order_brief_document_failure_rechecks_grants_and_preserves_back_navigation(self):
        page = self.page
        self.config['platform'].update(accessScope='same', loadTimeoutMs=20000)
        self.config['groups'][0]['apps'].append(dict(
            id='orderiq', name='订单分析', url='/orders/', enabled=True, status='ready'))
        self.json_responses['/orders/api/annotations'] = {'entries': []}
        self.json_responses['/orders/api/catalog'] = {'subjects': []}
        status = 503
        document = """<button onclick="parent.postMessage({type:'order-brief:back'},location.origin)">返回</button>
          <script>if (frameElement.id==='order-brief-frame')
          parent.postMessage({type:'order-brief:size',height:220},location.origin)</script>"""
        page.route('**/orders/', lambda r: r.fulfill(status=status, content_type='text/html',
                   body=document if status == 200 else '<title>Unavailable</title>'))
        page.reload()
        panel = page.locator('#order-brief')
        panel.get_by_text('暂时无法加载').wait_for(timeout=5000)
        self.assertEqual(panel.locator('iframe').count(), 0)
        for status in [403, 401]:
            with page.expect_response('**/config/apps.json', timeout=5000):
                panel.get_by_role('button', name='重试').click()
            panel.get_by_text('暂无访问权限').wait_for(timeout=5000)
            self.assertEqual(panel.locator('iframe').count(), 0)
        status = 200
        self.navigate('orderiq')
        self.frame().get_by_text('返回').click()
        page.wait_for_url('**/#/home', timeout=5000)
        panel.get_by_role('button', name='重试').click()
        ready = panel.locator('iframe:not(.loading)')
        ready.wait_for(timeout=5000)
        self.assertEqual(ready.get_attribute('referrerpolicy'), 'same-origin')

    def test_order_brief_is_scoped_and_links_to_a_retained_order_frame(self):
        self.assertTrue(self.page.locator('#order-brief').is_hidden())
        self.assertEqual(self.page.locator('#order-brief-frame').count(), 0)
        self.config['platform']['accessScope'] = 'with-order'
        self.config['groups'][0]['apps'].append({
            'id': 'orderiq', 'name': '订单分析', 'url': '/alternate-order/',
            'enabled': True, 'status': 'ready',
        })
        self.json_responses['/alternate-order/api/annotations'] = {'entries': []}
        self.json_responses['/alternate-order/api/catalog'] = {'subjects': []}
        document = """<button>test</button><script>
            const send = (type, selection) => parent.postMessage({type, selection, height:250}, location.origin);
            const button = document.querySelector('button');
            if (frameElement.id === 'order-brief-frame') {
                send('order-brief:size');
                let clicks = 0;
                button.onclick = () => send('order-brief:open', ++clicks);
            } else {
                window.onmessage = e => {
                    if (e.data.type === 'order-brief:open') button.textContent = 'chart ' + e.data.selection;
                };
                button.onclick = () => send('order-brief:back');
            }
        </script>"""
        self.page.route('**/alternate-order/', lambda route: route.fulfill(content_type='text/html', body=document))
        self.page.reload()
        card = self.page.locator('#home-title + #order-brief iframe:not(.loading)')
        card.wait_for(timeout=5000)
        self.assertAlmostEqual(card.bounding_box()['height'], 250 * WORKSPACE_SCALE, delta=1)
        self.assertEqual(self.page.locator('#order-brief + #reconciliation-panel').count(), 1)

        def click_in_frame(selector, text):
            # Convert frame-local CSS pixels to the visible, scaled mouse position.
            button = self.page.frame_locator(selector).get_by_text(text, exact=True)
            button.wait_for(timeout=3000)
            x, y = button.evaluate('''el => {
                const r = el.getBoundingClientRect();
                return [r.left + r.width / 2, r.top + r.height / 2];
            }''')
            rect = self.page.locator(selector).bounding_box()
            self.page.mouse.click(rect['x'] + x * WORKSPACE_SCALE, rect['y'] + y * WORKSPACE_SCALE)

        for click in [1, 2]:
            click_in_frame('#order-brief-frame', 'test')
            click_in_frame('#app-frame', f'chart {click}')
            card.wait_for(timeout=3000)
        self.config['groups'][0]['apps'].pop()
        self.config['platform']['accessScope'] = 'without-order'
        self.navigate('alpha')
        self.assertEqual(self.page.locator('#order-brief-frame,iframe[data-app="orderiq"]').count(), 0)

    def open_calendar(self, entries, subjects, *, catalog_status=200):
        self.config['groups'][0]['apps'].append({
            'id': 'orderiq', 'name': '订单分析', 'url': '/alternate-order/',
            'enabled': True, 'status': 'ready',
        })
        self.json_responses['/alternate-order/api/annotations'] = {'entries': entries}
        self.json_responses['/alternate-order/api/catalog'] = {'subjects': subjects}
        self.status['/alternate-order/api/catalog'] = catalog_status
        self.page.context.new_cdp_session(self.page).send('Emulation.setTimezoneOverride', {'timezoneId': 'America/Los_Angeles'})
        self.page.clock.set_fixed_time('2026-12-31T17:30:00Z')
        self.page.reload()
        calendar = self.page.locator('#workbench-calendar')
        calendar.wait_for(state='visible')
        return calendar

    def test_calendar_places_order_notes_on_dates_and_tracks_iso_weeks_across_new_year(self):
        model_note = {'date': '2027-01-08', 'text': '样例车型上市'}
        entries = [
            {'id': 'jan-note', 'date': '2027-01-06', 'subject': 'brand', 'text': '一月锁单跟进'},
            {'id': 'dec-note', 'date': '2026-12-10', 'subject': 'brand', 'text': '十二月权益调整'},
        ]
        subjects = [
            {'id': 'brand', 'name': '样例品牌', 'stage_annotations': [model_note]},
            {'id': 'model', 'name': '样例车型', 'stage_annotations': [model_note]},
        ]
        calendar = self.open_calendar(entries, subjects)
        # Shanghai is already in January even though the browser clock still shows December.
        self.assertTrue(calendar.locator('[data-date="2027-01-20"]').is_visible())
        jan6 = calendar.locator('[data-date="2027-01-06"]')
        jan8 = calendar.locator('[data-date="2027-01-08"]')
        jan6.get_by_text('一月锁单跟进', exact=False).first.wait_for()
        self.assertNotIn('一月锁单跟进', calendar.locator('[data-date="2027-01-07"]').inner_text())
        self.assertIn('样例车型上市', jan8.inner_text())
        self.assertTrue(jan8.locator('.calendar-snippet--stage').is_visible())
        self.assertTrue(calendar.get_by_role('button', name='本月', exact=True).is_disabled())
        jan8.get_by_role('button').click()
        details = self.page.locator('#calendar-day-details')
        details.wait_for(state='visible')
        self.assertEqual(details.inner_text().count('样例车型上市'), 1)
        details.get_by_role('button', name='关闭当日标注').click()
        details.wait_for(state='hidden')
        jan8.get_by_role('button').press('Enter')
        details.wait_for(state='visible')
        self.assertEqual(details.locator('button:focus').count(), 1)
        self.assertEqual(details.locator('button').get_attribute('aria-describedby'), 'calendar-detail-title')
        self.page.keyboard.press('Escape')
        details.wait_for(state='hidden')
        self.assertEqual(jan8.locator('button:focus').count(), 1)
        for day, week in (('2027-01-01', 'W53'), ('2027-01-04', 'W01')):
            row = calendar.locator('tr').filter(has=self.page.locator(f'[data-date="{day}"]'))
            self.assertEqual(row.locator('th[scope="row"]').inner_text(), week)
        calendar.get_by_role('button', name='上个月').click()
        self.assertTrue(calendar.get_by_role('button', name='回到本月', exact=True).is_enabled())
        self.assertIn('十二月权益调整', calendar.locator('[data-date="2026-12-10"]').inner_text())
        calendar.get_by_role('button', name='下个月').click()
        self.assertTrue(jan6.is_visible())
        self.assertEqual(self.counts['GET', '/orderiq/api/annotations'], 0)

    def test_calendar_date_opens_all_notes_on_a_narrow_screen(self):
        self.page.set_viewport_size({'width': 390, 'height': 844})
        messages = ['样例备注甲', '样例备注乙', '样例备注丙', '样例备注丁']
        entries = [
            {'id': str(index), 'date': '2027-01-08', 'subject': 'brand', 'text': message}
            for index, message in enumerate(messages)
        ]
        entries.append({'id': 'other-day', 'date': '2027-01-09', 'subject': 'brand', 'text': '另一天的事'})
        calendar = self.open_calendar(entries, [{'id': 'brand', 'name': '样例品牌', 'stage_annotations': []}])
        calendar.locator('[data-date="2027-01-08"]').get_by_role('button').click()
        details = self.page.locator('#calendar-day-details')
        details.wait_for(state='visible')
        for message in messages:
            self.assertIn(message, details.inner_text())
        self.assertNotIn('另一天的事', details.inner_text())
        self.assertLessEqual(self.page.evaluate('document.documentElement.scrollWidth'), 390)
        calendar.locator('[data-date="2027-01-09"]').get_by_role('button').click()
        self.assertIn('另一天的事', details.inner_text())
        self.assertNotIn('样例备注甲', details.inner_text())

    def test_calendar_shows_custom_notes_even_when_order_catalog_is_unavailable(self):
        calendar = self.open_calendar([
            {'id': 'saved', 'date': '2027-01-06', 'subject': 'brand', 'text': '保留的日标注'}
        ], [], catalog_status=503)
        cell = calendar.locator('[data-date="2027-01-06"]')
        cell.get_by_text('保留的日标注', exact=False).first.wait_for()
        self.assertTrue(calendar.get_by_role('button', name='下个月').is_enabled())

    def test_home_coalesces_inflight_refresh_and_preserves_calendar_tiles(self):
        detail = self.register_reconciliation()
        self.json_responses[detail] = None
        paths = (detail, '/alternate-order/api/annotations', '/alternate-order/api/catalog')
        gate = threading.Event()
        for path in paths:
            self.delays['GET', path] = gate
        calendar = self.open_calendar([{'date': '2027-01-08', 'text': '原始批注', 'subject': '*'}], [])
        self.page.evaluate("""() => {
            for (let i=0; i<10; i++) document.dispatchEvent(new Event('visibilitychange'));
        }""")
        gate.set()
        tile = calendar.locator('[data-date="2027-01-08"] button')
        tile.wait_for()
        self.page.get_by_text('暂无对账周报', exact=True).wait_for()
        self.assertEqual([self.counts['GET', path] for path in paths], [1, 1, 1])
        original = tile.element_handle()
        tile.click()
        self.assertEqual(original.get_attribute('aria-expanded'), 'true')
        self.page.keyboard.press('Escape')
        self.assertTrue(original.evaluate('(el) => el.isConnected && document.activeElement === el'))
        self.assertEqual(original.get_attribute('aria-expanded'), 'false')

    def test_business_account_reaches_sop_and_vehicle_config_on_load_switch_and_signout(self):
        apps = self.config['groups'][0]['apps']
        for name in ('sop', 'vehicle-config'):
            apps.append(dict(apps[0], id=name, name=name, url=f'/{name}/'))
        self.page.add_init_script("""window.addEventListener('message', event => {
            if (event.source === parent && event.origin === location.origin)
                window.lastAccount = event.data.account;
        });""")
        self.page.goto(self.origin + '/alpha/')
        self.page.evaluate("""() => {
            const portal = document.createElement('iframe');
            portal.id = 'workbench';
            portal.src = '/#/app/sop';
            document.body.append(portal);
        }""")
        workbench = self.page.locator('#workbench').element_handle().content_frame()
        send = """account => document.querySelector('#workbench').contentWindow.postMessage(
            {account, roleCode:1, roleName:'计划员'}, location.origin)"""
        workbench.wait_for_selector('#app-nav a')
        self.page.evaluate(send, 'account-a')
        sop = workbench.locator('#app-frame[data-app="sop"]').element_handle().content_frame()
        sop.wait_for_function("window.lastAccount === 'account-a'")

        workbench.evaluate("location.hash='/app/vehicle-config'")
        config = workbench.locator('#app-frame[data-app="vehicle-config"]').element_handle().content_frame()
        config.wait_for_function("window.lastAccount === 'account-a'")
        workbench.evaluate("location.hash='/app/beta'")
        other = workbench.locator('#app-frame[data-app="beta"]').element_handle().content_frame()
        for account in ('account-b', ''):
            self.page.evaluate(send, account)
            for target in (sop, config):
                target.wait_for_function("account => window.lastAccount === account", arg=account)
            self.assertIsNone(other.evaluate('window.lastAccount'))

    def test_home_grant_controls_bookmarks_summaries_and_revocation(self):
        page = self.page
        platform = self.config['platform']
        platform.update(accessScope='apps-only', canAccessHome=False, defaultApp=None)
        apps = self.config['groups'][0]['apps']
        reconcile = self.register_reconciliation()
        apps.append(dict(id='orderiq', name='订单分析', url='/orders/', enabled=True, status='ready'))
        page.goto(self.origin + '/?member#/home')
        page.wait_for_selector('#app-frame[data-app="alpha"]')
        self.assertEqual(page.evaluate('location.hash'), '#/app/alpha')
        self.assertIsNone(page.locator('.brand').get_attribute('href'))
        self.assertTrue(page.locator('#home-link').is_hidden())
        self.assertEqual(page.locator('#home-view > *').count(), 0)
        self.assertFalse(any(path.startswith(('/orders/', '/custom-sop/')) for method, path in self.counts))
        self.navigate('pending', ready=False)
        page.wait_for_selector('#frame-overlay:visible #frame-message:not(:empty)')
        self.assertTrue(page.locator('#back-home').is_hidden())
        self.navigate('beta')
        page.evaluate("location.hash='/home'")
        page.wait_for_selector('#app-frame[data-app="alpha"]')

        # Home may change independently of all business grants.
        self.page.route('**/orders/', lambda r: r.fulfill(content_type='text/html', body='<title>Orders</title>'))
        platform.update(accessScope='with-home', canAccessHome=True, loadTimeoutMs=20000)
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        with page.expect_request(lambda r: r.url.endswith(reconcile + '?home=1')):
            page.locator('#home-link').click()
        page.wait_for_selector('#home-apps a')
        page.wait_for_selector('#order-brief-frame', state='attached')
        platform.update(accessScope='revoked', canAccessHome=False)
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        page.wait_for_selector('#app-frame[data-app="alpha"]')
        self.assertEqual(page.locator('#home-view > *, #order-brief-frame').count(), 0)
        self.assertTrue(page.locator('#home-link').is_hidden())
        self.assertEqual(page.evaluate('location.hash'), '#/app/alpha')

        apps.clear()
        platform.update(accessScope='admin-only', canManageAccess=True)
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        page.wait_for_selector('#empty-directory')
        self.assertEqual(page.evaluate('location.hash'), '#/no-access')
        self.assertTrue(page.locator('#access-manage').is_visible())
        self.assertEqual(page.locator('#home-view:visible, #app-view:visible, iframe').count(), 0)
        page.set_viewport_size({'width': 390, 'height': 844})
        page.locator('#nav-toggle').click()
        self.assertTrue(page.locator('#access-manage:focus').count())

    def test_scoped_registry_hides_unavailable_modules_and_handles_empty_access(self):
        self.config['platform'].update(accessScope='first', loadTimeoutMs=20000)
        apps = self.config['groups'][0]['apps']
        apps[:] = [apps[0]]
        self.page.goto(self.origin + '/?scoped#/app/sop')
        self.page.wait_for_selector('#app-nav [data-app="alpha"]')
        self.assertEqual(self.page.evaluate("location.hash"), '#/home')
        for width in (1440, 390):
            self.page.set_viewport_size({'width': width, 'height': 870})
            self.assertEqual(self.page.locator('#home-apps a').all_inner_texts(), ['alpha'])
            self.assertEqual(self.page.locator('#reconciliation-panel:visible,#workbench-calendar:visible').count(), 0)
            self.assertLessEqual(self.page.evaluate('document.documentElement.scrollWidth'), width)
        self.assertFalse(any('/api/' in path or path.startswith('/sop/') for method, path in self.counts))
        self.navigate('alpha')
        self.config['platform']['accessScope'] = 'second'
        apps.clear()
        self.page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        self.page.get_by_text('当前账号暂无可访问的应用').wait_for()
        self.assertEqual(self.page.evaluate("location.hash"), '#/home')
        self.assertEqual(self.page.locator('#app-nav a,#home-apps a,iframe').count(), 0)
        title = self.page.locator('#home-title').bounding_box()
        empty = self.page.locator('#empty-directory').bounding_box()
        self.assertGreaterEqual(empty['y'], title['y'] + title['height'])
        self.assertLess(empty['y'] + empty['height'], 870)
        self.assertFalse(any('/api/' in path for method, path in self.counts))
        self.assertLessEqual(self.page.evaluate('document.documentElement.scrollWidth'), 390)

    def test_resume_shows_only_pending_status_until_scope_is_verified(self):
        page = self.page
        self.config['platform'].update(accessScope='same')
        page.goto(self.origin + '/?scoped#/app/alpha')
        draft = self.frame().get_by_role('textbox')
        draft.fill('draft')
        gate = self.delays['GET', '/config/apps.json'] = threading.Event()
        switch = """hidden => {
            Object.defineProperty(document, 'hidden', {value:hidden,configurable:true});
            document.dispatchEvent(new Event('visibilitychange'));
        }"""
        page.evaluate(switch, True)
        with page.expect_request('**/config/apps.json'):
            page.evaluate(switch, False)
        try:
            page.locator('#session-check').wait_for()
            self.assertTrue(page.locator('.shell').is_hidden())
        finally:
            gate.set()
        page.locator('#session-check').wait_for(state='hidden')
        self.assertEqual(draft.input_value(), 'draft')

    def test_scoped_frames_keep_same_account_drafts_but_reset_on_switch_and_signout(self):
        self.config['platform'].update(accessScope='first', loadTimeoutMs=20000)
        self.page.goto(self.origin + '/alpha/')
        self.page.evaluate("""() => {
            const portal = document.createElement('iframe');
            portal.id = 'workbench';
            portal.src = '/#/app/alpha';
            document.body.append(portal);
        }""")
        host = self.page.locator('#workbench').element_handle().content_frame()
        active = host.frame_locator('#app-frame')
        draft = active.get_by_role('textbox')
        draft.fill('a draft')
        send = """account => document.querySelector('#workbench').contentWindow.postMessage(
            {account, roleCode: 'planner', roleName: '计划员'}, location.origin)"""
        self.page.evaluate(send, 'a')
        self.page.evaluate(send, 'a')
        host.evaluate("location.hash='/app/beta'")
        host.wait_for_selector('#app-frame[data-app="beta"]')
        host.evaluate("location.hash='/app/alpha'")
        host.wait_for_selector('#app-frame[data-app="alpha"]')
        self.assertEqual(draft.input_value(), 'a draft')
        self.assertEqual(host.locator('iframe').count(), 2)
        self.status['/config/apps.json'] = 503
        host.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        host.get_by_text('工作空间暂时无法加载').wait_for()
        self.assertFalse(host.locator('#app-view').is_visible())
        del self.status['/config/apps.json']
        host.locator('#boot-state button').click()
        host.wait_for_selector('#app-frame[data-app="alpha"]')
        self.assertEqual(draft.input_value(), 'a draft')
        old = host.locator('#app-frame').element_handle()
        self.config['platform']['accessScope'] = 'second'
        self.config['groups'][0]['apps'] = self.config['groups'][0]['apps'][:1]
        self.page.evaluate(send, 'b')
        old.wait_for_element_state('hidden')
        self.assertEqual(draft.input_value(), '')
        self.assertEqual(host.locator('iframe').count(), 1)
        self.assertEqual(host.locator('#app-nav [data-app="beta"]').count(), 0)
        self.page.evaluate(send, '')
        host.get_by_text('已退出登录').wait_for()
        self.assertEqual(host.locator('iframe,#app-nav a').count(), 0)
        self.page.evaluate(send, 'b')
        host.wait_for_selector('#app-frame[data-app="alpha"]')
        self.status['/config/apps.json'] = 403
        host.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        host.get_by_text('工作空间暂时无法加载').wait_for()
        self.assertEqual(host.locator('iframe,#app-nav a,#home-apps a').count(), 0)

    def test_scoped_revocation_removes_summary_and_does_not_retry_forever(self):
        self.page.clock.install()
        self.config['platform']['accessScope'] = 'first'
        path = self.register_reconciliation()
        self.json_responses[path] = {'week_of': '2026-12-07', 'months': ['2026-12'], 'result': {
            'groups': [], 'issues': [{'category': 'risk', 'title': '旧核对记录', 'detail': '旧核对说明'}]}}
        self.page.reload()
        self.page.get_by_text('旧核对记录').wait_for()
        self.assertTrue(self.page.locator('#workbench-calendar').is_hidden())
        self.status[path] = 403
        self.page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        self.page.get_by_text('暂无访问权限', exact=True).wait_for()
        self.assertNotIn('旧核对', self.page.locator('#home-view').inner_text())
        self.assertEqual(self.counts['GET', path], 2)
        background = []
        self.page.on('request', lambda r: background.append(r.url) if path in r.url else None)
        self.page.clock.fast_forward(31000)
        self.assertEqual(background, [])
        self.config['platform']['accessScope'] = 'second'
        self.config['groups'][0]['apps'].pop()
        self.page.locator('.reconciliation-retry').click()
        self.page.wait_for_selector('#app-nav [data-app="sop"]', state='detached')
        self.assertTrue(self.page.locator('#reconciliation-panel').is_hidden())

    def test_all_apps_preserve_documents_drafts_and_history_without_new_requests(self):
        instances = {}
        for app in ('alpha', 'beta'):
            self.navigate(app)
            # Business pages recognize their workbench host on the very first load.
            self.assertTrue(self.frame().evaluate(
                """app => window.frameElement.matches(`#frame-container > iframe[data-app="${app}"]`)""", app))
            self.frame().get_by_role('textbox').fill(app + ' draft')
            instances[app] = self.frame().evaluate('window.instance')
        self.navigate('home')
        for app in ('alpha', 'beta') * 2 + ('alpha',):
            self.navigate(app)
            self.assertEqual(self.frame().evaluate('window.instance'), instances[app])
            self.assertEqual(self.frame().get_by_role('textbox').input_value(), app + ' draft')
            self.assertEqual(self.counts['HEAD', f'/{app}/'], 1)
            self.assertEqual(self.counts['GET', f'/{app}/'], 1)
            self.assertEqual(self.page.locator('iframe').count(), len(instances))
            self.assertEqual(self.page.locator('iframe:visible').count(), 1)
        self.page.go_back()
        self.page.wait_for_function("() => document.querySelector('#app-frame')?.dataset.app==='beta'")
        self.assertEqual(self.frame().evaluate('window.instance'), instances['beta'])
        self.page.reload()
        self.page.wait_for_selector('#frame-overlay', state='hidden')
        self.assertNotEqual(self.frame().evaluate('window.instance'), instances['beta'])
        self.assertEqual(self.page.locator('iframe').count(), 1)

    def test_failed_get_after_head_discards_document_and_retries(self):
        for app, head, status, message in (
                ('alpha', 200, 503, '业务服务暂不可用'), ('beta', 405, 404, '尚未找到应用页面')):
            self.status['HEAD', f'/{app}/'] = head
            self.status['GET', f'/{app}/'] = status
            self.navigate(app, ready=False)
            self.page.wait_for_selector('#retry-app', state='visible')
            self.assertIn(message, self.page.locator('#frame-detail').inner_text())
            self.assertNotIn('维护', self.page.locator('#frame-detail').inner_text())
            self.assertEqual(self.page.locator(f'iframe[data-app="{app}"]').count(), 0)
            self.status['GET', f'/{app}/'] = 200
            self.page.locator('#retry-app').click()
            self.page.wait_for_selector('#frame-overlay', state='hidden')
            self.assertEqual(self.counts['GET', f'/{app}/'], 2)

    def test_frame_status_falls_back_to_proxy_timing_in_older_browsers(self):
        self.page.add_init_script("""Object.defineProperty(PerformanceNavigationTiming.prototype,
            'responseStatus', {value: undefined});""")
        def respond(route):
            status = 502 if route.request.method == 'GET' else 200
            route.fulfill(status=status, content_type='text/html', body='test document',
                          headers={'Server-Timing': f'planhub-document;desc="{status}"'})

        self.page.route('**/alpha/', respond)
        self.navigate('alpha', ready=False)
        self.page.wait_for_selector('#retry-app', state='visible')
        self.assertIn('业务服务暂不可用', self.page.locator('#frame-detail').inner_text())
        self.assertEqual(self.page.locator('iframe').count(), 0)

    def test_calendar_and_recovery_controls_at_both_widths(self):
        detail = self.register_reconciliation()
        self.json_responses[detail] = None
        self.status[detail] = 503
        self.open_calendar([], [], catalog_status=503)
        self.page.emulate_media(reduced_motion='reduce')
        self.status['/alpha/'] = 503
        for width, height in ((1440, 36), (390, 44)):
            with self.subTest(width=width):
                self.page.set_viewport_size({'width': width, 'height': 900})
                self.navigate('home')
                self.page.mouse.move(0, 0)
                for selector in ('.calendar-retry', '.reconciliation-retry', '.calendar-nav'):
                    control = self.page.locator(selector)
                    control.wait_for(state='visible')
                    self.assertGreaterEqual(control.bounding_box()['height'], height * WORKSPACE_SCALE - 0.1)
                month = self.page.locator('[data-month-step="0"]')
                self.assertTrue(month.is_disabled())
                nav = self.page.locator('.calendar-nav').bounding_box()
                heading = self.page.locator('#calendar-title').bounding_box()
                self.assertLess(heading['y'], nav['y'] + nav['height'])
                self.assertLess(nav['y'], heading['y'] + heading['height'])
                self.assertLessEqual(self.page.evaluate('document.documentElement.scrollWidth'), width)
                self.navigate('alpha', ready=False)
                retry = self.page.locator('#retry-app')
                retry.wait_for(state='visible')
                for control in (retry, self.page.locator('#back-home')):
                    self.assertGreaterEqual(control.bounding_box()['height'], height * WORKSPACE_SCALE - 0.1)
                    self.assertTrue(control.is_enabled())
                retry.focus()
                self.page.keyboard.press('Tab')
                self.assertTrue(self.page.locator('#back-home').evaluate(
                    "e => e.matches(':focus-visible') && parseFloat(getComputedStyle(e).outlineWidth) > 0"))

    def test_failure_retry_and_pending_do_not_reuse_failed_documents(self):
        self.status['/alpha/'] = 503
        self.navigate('alpha', ready=False)
        self.page.wait_for_selector('#retry-app', state='visible')
        self.assertTrue(self.page.locator('#back-home').is_visible())
        self.assertEqual(self.page.locator('#frame-status-icon').get_attribute('data-tone'), 'error')
        self.assertEqual(self.page.locator('iframe').count(), 0)
        self.status['/alpha/'] = 200
        self.page.locator('#retry-app').click()
        self.page.wait_for_selector('#frame-overlay', state='hidden')
        self.assertEqual(self.counts['HEAD', '/alpha/'], 2)
        self.navigate('pending', ready=False)
        self.page.wait_for_function("() => document.querySelector('#frame-message').textContent==='应用尚未接入'")
        self.assertEqual(self.page.locator('#frame-status-icon').get_attribute('data-tone'), 'pending')
        self.assertTrue(self.page.locator('#back-home').is_visible())
        self.assertEqual(self.counts['GET', '/pending/'], 0)
        self.assertEqual(self.page.locator('iframe:visible').count(), 0)

    def test_cancelled_probe_cannot_replace_the_current_app(self):
        gate = self.delays['HEAD', '/alpha/'] = threading.Event()
        self.navigate('alpha', ready=False)
        self.page.wait_for_function("() => document.querySelector('#frame-message').textContent==='正在打开alpha'")
        self.navigate('beta')
        gate.set()
        self.page.wait_for_timeout(200)
        self.assertEqual(self.page.locator('#app-frame').get_attribute('data-app'), 'beta')
        self.assertEqual(self.counts['GET', '/alpha/'], 0)
        self.navigate('alpha')
        self.assertEqual(self.counts['GET', '/alpha/'], 1)

    def test_embedded_page_meets_sidebar_and_viewport_edges(self):
        self.navigate('alpha')
        self.page.emulate_media(reduced_motion='reduce')
        for width in (1440, 390):
            self.page.set_viewport_size({'width': width, 'height': 900})
            for expanded in (False, True):
                with self.subTest(width=width, expanded=expanded):
                    toggle = self.page.locator('#nav-toggle')
                    if toggle.get_attribute('aria-expanded') != str(expanded).lower():
                        toggle.click()
                    box = self.page.locator('#app-frame').bounding_box()
                    rail = self.page.locator('.sidebar').bounding_box()
                    expected_x = 48 * WORKSPACE_SCALE if (width <= 640 and expanded) else rail['x'] + rail['width']
                    self.assertAlmostEqual(rail['width'], (145 if expanded else (48 if width <= 640 else 56)) * WORKSPACE_SCALE, delta=1)
                    self.assertAlmostEqual(box['x'], expected_x, delta=1)
                    self.assertAlmostEqual(box['y'], 0, delta=1)
                    self.assertAlmostEqual(box['x'] + box['width'], width, delta=1)
                    self.assertAlmostEqual(box['y'] + box['height'], 900, delta=1)
                    child = self.frame()
                    self.assertAlmostEqual(child.evaluate('innerWidth') * WORKSPACE_SCALE, box['width'], delta=1)
                    self.assertAlmostEqual(child.evaluate('innerHeight') * WORKSPACE_SCALE, box['height'], delta=1)
                    self.assertEqual(self.page.evaluate('document.documentElement.scrollHeight'), 900)
                    divider_bottom = self.page.evaluate('''() => {
                        const heading = document.querySelector('.sidebar-heading').getBoundingClientRect();
                        const appNav = document.querySelector('#app-nav').getBoundingClientRect();
                        return [Math.round(heading.bottom), Math.round(appNav.top)];
                    }''')
                    self.assertLessEqual(divider_bottom[0], divider_bottom[1])

    def test_sidebar_positions_stay_fixed_across_apps(self):
        def positions():
            return self.page.locator('.sidebar-heading, #home-link, #app-nav a, #nav-toggle').evaluate_all(
                'els => els.map(el => [el.offsetTop, el.offsetHeight])')

        for width in (1440, 390):
            self.page.set_viewport_size({'width': width, 'height': 900})
            for expanded in (False, True):
                toggle = self.page.locator('#nav-toggle')
                if toggle.get_attribute('aria-expanded') != str(expanded).lower():
                    toggle.click()
                original = positions()
                for app in ('alpha', 'beta', 'alpha', 'home'):
                    self.navigate(app)
                    self.assertEqual(positions(), original, (width, expanded, app))

    def test_sidebar_visual_baselines(self):
        from PIL import Image, ImageChops
        self.navigate('alpha')
        self.page.emulate_media(reduced_motion='reduce')
        folder = ROOT / 'tests' / 'visual-baselines'
        update = os.environ.get('PLANHUB_UPDATE_VISUAL_BASELINES') == '1'
        for width in (1440, 390):
            self.page.set_viewport_size({'width': width, 'height': 900})
            for expanded in (False, True):
                with self.subTest(width=width, expanded=expanded):
                    toggle = self.page.locator('#nav-toggle')
                    if toggle.get_attribute('aria-expanded') != str(expanded).lower():
                        toggle.click()
                    expected = folder / f'sidebar-{width}-{"open" if expanded else "closed"}.png'
                    # Only synthetic navigation goes into Git. App pixels belong to the child project.
                    self.page.mouse.move(width - 1, 850)
                    image = self.page.locator('.sidebar').screenshot(animations='disabled')
                    if update:
                        folder.mkdir(exist_ok=True)
                        expected.write_bytes(image)
                    with Image.open(expected) as baseline, Image.open(io.BytesIO(image)) as actual:
                        self.assertEqual(actual.size, baseline.size)
                        diff = ImageChops.difference(baseline.convert('RGB'), actual.convert('RGB'))
                        changed = sum(diff.convert('L').histogram()[25:])
                        self.assertLessEqual(changed, actual.width * actual.height * 0.005)

    def test_collapsed_sidebar_shows_instant_tooltip_on_hover_and_focus(self):
        alpha = self.page.locator('#app-nav a[data-app="alpha"]')
        tooltip = self.page.locator('#nav-tooltip')
        self.assertTrue(tooltip.is_hidden())
        alpha.hover()
        tooltip.wait_for(state='visible')
        self.assertEqual(tooltip.inner_text(), 'alpha')
        icon, tip = alpha.bounding_box(), tooltip.bounding_box()
        self.assertGreater(tip['x'], icon['x'] + icon['width'])
        self.assertAlmostEqual(tip['y'] + tip['height']/2, icon['y'] + icon['height']/2, delta=1)
        self.page.mouse.move(700, 400)
        tooltip.wait_for(state='hidden')
        self.page.keyboard.press('Tab')
        self.page.locator('#home-link').focus()
        tooltip.wait_for(state='visible')
        self.page.locator('#nav-toggle').click()
        tooltip.wait_for(state='hidden')

    def test_drawer_keeps_keyboard_inside_and_releases_background_at_breakpoint(self):
        self.page.set_viewport_size({'width': 390, 'height': 844})
        toggle = self.page.locator('#nav-toggle')
        main = self.page.locator('#main')
        toggle.click()
        self.assertTrue(self.page.locator('#home-link:focus').count())
        for direction in ('Tab', 'Shift+Tab'):
            for _ in range(8):
                self.page.keyboard.press(direction)
                self.assertTrue(self.page.evaluate("document.querySelector('.sidebar').contains(document.activeElement)"))
        self.page.keyboard.press('Escape')
        self.assertTrue(self.page.locator('#nav-toggle:focus').count())
        self.assertFalse(main.evaluate('el => el.inert'))
        toggle.click()
        self.page.keyboard.press('Tab')
        self.assertTrue(self.page.locator('a[data-app="alpha"]:focus').count())
        self.page.keyboard.press('Enter')
        self.page.wait_for_url('**/#/app/alpha')
        self.page.wait_for_selector('#frame-overlay', state='hidden')
        self.assertFalse(main.evaluate('el => el.inert'))
        toggle.click()
        self.assertTrue(main.evaluate('el => el.inert'))
        self.page.set_viewport_size({'width': 641, 'height': 844})
        self.page.locator('#main:not([inert])').wait_for(state='attached')
        self.page.set_viewport_size({'width': 640, 'height': 844})
        self.page.locator('#main[inert]').wait_for(state='attached')
        self.assertTrue(self.page.locator('a[data-app="alpha"]:focus').count())

    def test_mobile_navigation_keeps_hidden_pages_out_of_focus_order(self):
        for width, height in ((375, 812), (812, 375)):
            self.page.set_viewport_size({'width': width, 'height': height})
            self.navigate('alpha')
            self.navigate('beta')
            self.assertEqual(self.page.locator('iframe:visible').count(), 1)
            self.assertEqual(self.page.locator('iframe[hidden]').count(), 1)
            self.page.locator('#nav-toggle').click()
            self.assertEqual(self.page.locator('#nav-toggle').get_attribute('aria-expanded'), 'true')
            self.page.get_by_role('link', name='alpha', exact=True).focus()
            self.page.keyboard.press('Enter')
            self.page.wait_for_function("() => document.querySelector('#app-frame')?.dataset.app==='alpha'")
            self.assertEqual(self.page.locator('iframe:visible').count(), 1)
            if width <= 640:
                self.assertEqual(self.page.locator('#nav-toggle').get_attribute('aria-expanded'), 'false')
                self.page.locator('#nav-toggle').click()
                self.assertTrue(self.page.locator('#nav-backdrop').is_visible())
                self.page.locator('#nav-backdrop').click(position={'x': 300, 'y': 300})
                self.assertEqual(self.page.locator('#nav-toggle').get_attribute('aria-expanded'), 'false')
                self.page.locator('#nav-toggle').click()
                self.page.keyboard.press('Escape')
                self.assertEqual(self.page.locator('#nav-toggle').get_attribute('aria-expanded'), 'false')
            else:
                self.page.locator('#nav-toggle').click()
            self.assertLessEqual(self.page.evaluate('document.documentElement.scrollWidth'), width)

    def test_document_timeout_is_removed_and_retry_starts_fresh(self):
        gate = self.delays['GET', '/alpha/'] = threading.Event()
        self.navigate('alpha', ready=False)
        self.page.wait_for_function("() => document.querySelector('#frame-message').textContent==='应用加载超时'")
        self.assertEqual(self.page.locator('iframe').count(), 0)
        gate.set()
        self.page.locator('#retry-app').click()
        self.page.wait_for_selector('#frame-overlay', state='hidden')
        self.assertEqual(self.counts['HEAD', '/alpha/'], 2)
        self.assertEqual(self.page.locator('iframe').count(), 1)

    def test_hidden_navigation_outside_app_is_discarded_without_covering_active_app(self):
        self.navigate('alpha')
        old = self.frame()
        old.get_by_role('link', name='Details').click()
        old.wait_for_url('**/alpha/details/')
        instance = old.evaluate('window.instance')
        self.navigate('beta')
        self.navigate('alpha')
        self.assertEqual(self.frame().evaluate('window.instance'), instance)
        self.navigate('beta')
        old.evaluate('() => { location.href="/escaped/"; }')
        self.page.wait_for_function("() => document.querySelectorAll('iframe').length===1")
        self.assertTrue(self.page.locator('#frame-overlay').is_hidden())
        self.navigate('alpha')
        self.assertEqual(self.counts['GET', '/alpha/'], 2)


if __name__ == '__main__':
    unittest.main()
