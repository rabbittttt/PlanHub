import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const script = readFileSync(new URL('../portal/js/frame-account.js', import.meta.url), 'utf8');
function portal(embedded, referrer=embedded ? 'https://outer.example' : '', ancestors=[]) {
  const origin = 'https://workbench.example';
  const parentOrigin = 'https://outer.example';
  const window = new EventTarget();
  window.parent = embedded ? {} : window;
  vm.runInNewContext(script, {window, Event, URL, location:{origin,ancestorOrigins:ancestors}, document:{referrer}});
  return {
    configure: (...args) => window.planHubFrameAccount.configure(...args),
    preview: () => window.planHubFrameAccount.useLocalPreview(),
    message(data, source=window.parent, origin=parentOrigin) {
      window.dispatchEvent(Object.assign(new Event('message'), {data, source, origin}));
    },
    read() {
      let result;
      window.planHubFrameAccount.send({postMessage(data, target) {
        assert.equal(target, origin);
        result = {...data};
      }});
      return result;
    }
  };
}

test('a nested portal retains the immediate parent account until SOP loads or reloads', () => {
  const app = portal(true);
  const alice = {account:'alice', roleCode:0, roleName:'计划员'};
  app.preview();
  app.message(alice, {});
  app.message(alice, undefined, 'https://other.example');
  assert.equal(app.read().account, '');
  app.message(alice);
  assert.equal(app.read().account, '');
  app.configure('https://outer.example');
  app.message({...alice,account:'unexpected'}, undefined, 'https://other.example');
  assert.deepEqual(app.read(), {...alice, roleCode:'0'});
  assert.equal(app.read().account, 'alice');
  app.message({...alice,account:'bob'});
  assert.equal(app.read().account, 'bob');
  app.message({account:''});
  assert.equal(app.read().account, '');
});

test('HIMA accepts all three fields from the configured parent only and clears invalid accounts', () => {
  const app = portal(true);
  const message = {account:'DEPT\\OWNER', roleCode:0, roleName:'成员'};
  app.message(message);
  app.configure('https://outer.example', null, true);
  assert.deepEqual(app.read(), {account:'owner', roleCode:'0', roleName:'成员'});
  app.message({...message,account:'intruder'}, undefined, 'https://workbench.example');
  app.message({...message,account:'intruder'}, {});
  assert.equal(app.read().account, 'owner');
  app.message({...message,account:'Bob@example.test'});
  assert.equal(app.read().account, 'bob');
  app.message({...message,account:'local-debug'});
  assert.equal(app.read().account, '');
  app.message({account:'owner'});
  assert.equal(app.read().account, '');
  assert.throws(()=>portal(false).configure('https://outer.example', null, true),/HIMA/);
});

test('an early parent account must match the verified employee and cannot supply an administrator role', () => {
  const app = portal(true);
  app.message({account:'DEPT\\OWNER'});
  app.configure('https://outer.example', 'owner');
  const identity = {account:'owner', roleCode:'member', roleName:'成员'};
  assert.deepEqual(app.read(), identity);
  app.message({account:'owner@dept.example', roleCode:'admin', roleName:'管理员'});
  assert.deepEqual(app.read(), identity);
  app.configure('https://outer.example', 'employee');
  assert.equal(app.read().account, '');
  app.message({account:'employee'});
  assert.equal(app.read().account, 'employee');
  app.message({account:''});
  assert.equal(app.read().account, '');
});

test('cross-origin legacy deployments forward early and late parent accounts without extra configuration', () => {
  for (const app of [portal(true, 'https://outer.example/portal/home'), portal(true, '', ['https://outer.example'])]) {
    const identity = {account:'planner', roleCode:0, roleName:'计划员'};
    app.message(identity);
    app.configure(null);
    assert.deepEqual(app.read(), {...identity,roleCode:'0'});
    app.message({...identity,account:'other'}, {}, 'https://outer.example');
    app.message({...identity,account:'other'}, undefined, 'https://different.example');
    assert.equal(app.read().account, 'planner');
    app.message({...identity,account:'next'});
    assert.equal(app.read().account, 'next');
  }
});

test('explicit deployment origin takes precedence over the embedding referrer', () => {
  const app=portal(true);
  const identity={account:'planner',roleCode:'1',roleName:'计划员'};
  app.message(identity);
  app.configure('https://configured.example');
  assert.equal(app.read().account,'');
  app.message(identity, undefined, 'https://configured.example');
  assert.deepEqual(app.read(),identity);
});

test('unknown parent origin leaves the display account empty', () => {
  const app = portal(true, '');
  app.message({account:'tester', roleCode:0, roleName:'计划员'});
  app.configure(null);
  assert.equal(app.read().account, '');
  app.message({account:'same',roleCode:0,roleName:'计划员'}, undefined, 'https://workbench.example');
  assert.equal(app.read().account,'same');
});

test('only an explicitly marked top-level preview supplies the debug account', () => {
  const app = portal(false);
  assert.equal(app.read().account, '');
  app.preview();
  assert.equal(app.read().account, 'local-debug');
});
