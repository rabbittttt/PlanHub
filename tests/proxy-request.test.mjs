import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {frameTiming, proxyRequest} from '../scripts/proxy-request.mjs';

async function serve(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('loopback preview forwarding does not duplicate the frame status', () => {
  const request = {method:'GET', headers:{'sec-fetch-dest':'iframe'}};
  const status = frameTiming(request, 502, 'timing;dur=1');
  assert.equal(frameTiming(request, 502, status), 'planhub-document;desc="502", timing;dur=1');
  assert.equal(frameTiming({method:'GET', headers:{}}, 502), undefined);
});

test('iframe GET status is exposed without replacing application content or timing metadata', async t => {
  const timing = 'planhub-document;desc="404", load;dur=9';
  const target = await serve(t, (request, response) => {
    response.writeHead(Number(request.url.slice(1)), {'Server-Timing': timing, 'Content-Type': 'text/html'});
    response.end('application response');
  });
  const portal = await serve(t, (request, response) => {
    proxyRequest(request, response, {target}, request.url, status => {
      response.writeHead(status);
      response.end();
    });
  });
  for (const code of [503, 200]) {
    for (const [method, dest] of [['GET', 'iframe'], ['GET', 'empty'], ['GET', 'document'], ['HEAD', 'iframe']]) {
      const response = await fetch(portal+'/'+code, {method, headers:{'Sec-Fetch-Dest':dest}});
      assert.equal(response.status, code);
      assert.equal(response.headers.get('server-timing'), method === 'GET' && dest === 'iframe'
        ? 'planhub-document;desc="' + code + '", ' + timing : timing);
      assert.equal(await response.text(), method === 'GET' ? 'application response' : '');
    }
  }
});
