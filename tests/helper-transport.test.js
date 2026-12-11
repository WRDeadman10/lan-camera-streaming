/**
 * @file helper-transport.test.js
 * Topology matrix for how the browser reaches the native control helper:
 * local server, LAN/tunnel server and a remote server (Oracle VM behind a domain).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HelperTransport,
  HelperMode,
  HelperStoredPortKey,
  buildHelperPortPlan,
  isHelperHealth,
  isLoopbackHostname
} from '../src/public/js/helper-transport.js';

const HelperHealth = { status: 'ok', running: true, heldKeys: 0, nativeStream: null };

/**
 * Fake browser network. helperPorts: ports on THIS PC where a helper answers. serverProxyOk: the page's server can
 * itself reach a helper (only true when the server shares the PC). blockLoopback: browser refuses http://127.0.0.1.
 */
function createNetwork({ helperPorts = [], serverProxyOk = false, blockLoopback = false, otherServicePorts = [], helperInfoPort = null } = {}) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const jsonResponse = (body, ok = true) => ({ ok, json: async () => body });
    const direct = /^http:\/\/127\.0\.0\.1:(\d+)\/health$/.exec(url);
    if (direct) {
      if (blockLoopback) {
        throw new TypeError('blocked');
      }
      const port = parseInt(direct[1], 10);
      if (helperPorts.includes(port)) {
        return jsonResponse(HelperHealth);
      }
      if (otherServicePorts.includes(port)) {
        return jsonResponse({ status: 'ok', version: '1.0.45', uptime: 5 });
      }
      throw new TypeError('connection refused');
    }
    if (url === '/api/helper/health') {
      return serverProxyOk ? jsonResponse(HelperHealth) : jsonResponse({ status: 'unavailable', running: false }, false);
    }
    if (url === '/api/helper-info') {
      return helperInfoPort ? jsonResponse({ port: helperInfoPort }) : jsonResponse({}, false);
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { calls, fetchFn };
}

function createStorage(initial = {}) {
  const data = { ...initial };
  return {
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = String(value);
    },
    data
  };
}

function createTransport(hostname, network, extra = {}) {
  return new HelperTransport({ hostname, fetchFn: network.fetchFn, probeTimeoutMs: 200, getPin: () => 'pin-1', ...extra });
}

test('isLoopbackHostname recognises only machine-local names', () => {
  assert.equal(isLoopbackHostname('localhost'), true);
  assert.equal(isLoopbackHostname('127.0.0.1'), true);
  assert.equal(isLoopbackHostname('[::1]'), true);
  assert.equal(isLoopbackHostname('192.168.1.20'), false);
  assert.equal(isLoopbackHostname('lan-camera.duckdns.org'), false);
  assert.equal(isLoopbackHostname(''), false);
});

test('isHelperHealth rejects unrelated services that answer /health', () => {
  assert.equal(isHelperHealth(HelperHealth), true);
  assert.equal(isHelperHealth({ status: 'ok', version: '1.0.45', uptime: 3 }), false);
  assert.equal(isHelperHealth(null), false);
});

test('buildHelperPortPlan puts the remembered and default ports first without duplicates', () => {
  const plan = buildHelperPortPlan(8770, 8768);
  assert.deepEqual(plan.first, [8770, 8768, 8765]);
  assert.equal(plan.rest.includes(8770), false);
  assert.equal(plan.rest.includes(8765), false);
  assert.equal(new Set([...plan.first, ...plan.rest]).size, plan.first.length + plan.rest.length);
  assert.equal(Math.max(...plan.rest), 8785);
});

test('T1 local server on localhost: helper found directly on the default port', async () => {
  const network = createNetwork({ helperPorts: [8765] });
  const transport = createTransport('localhost', network);
  const route = await transport.detect();
  assert.equal(route.mode, HelperMode.Direct);
  assert.equal(route.port, 8765);
  assert.equal(transport.httpUrl('/input'), 'http://127.0.0.1:8765/input');
  assert.equal(transport.wsUrl(), 'ws://127.0.0.1:8765');
  assert.equal(transport.fetchMode(), 'cors');
  assert.equal(transport.headers(true)['X-Access-Pin'], undefined);
});

test('T1b loopback page honours the port the co-located server reports', async () => {
  const network = createNetwork({ helperPorts: [8767], helperInfoPort: 8767 });
  const transport = createTransport('127.0.0.1', network);
  const route = await transport.detect();
  assert.equal(route.mode, HelperMode.Direct);
  assert.equal(route.port, 8767);
});

test('T4 remote server (Oracle): page on a public domain reaches the helper on the user PC directly and never asks the server for it', async () => {
  const network = createNetwork({ helperPorts: [8766] });
  const storage = createStorage();
  const transport = createTransport('lan-camera.duckdns.org', network, { storage });
  const route = await transport.detect();

  assert.equal(route.mode, HelperMode.Direct);
  assert.equal(route.port, 8766, 'a busy default port makes the helper use the next one; the scan must find it');
  assert.equal(transport.httpUrl('/health'), 'http://127.0.0.1:8766/health');
  assert.equal(network.calls.includes('/api/helper/health'), false, 'the server must not be asked: its loopback is the VM');
  assert.equal(network.calls.includes('/api/helper-info'), false, 'the server-side port hint is meaningless for a remote server');
  assert.equal(storage.data[HelperStoredPortKey], '8766', 'the working port is remembered');
  assert.equal(transport.headers(false)['X-Access-Pin'], undefined, 'no PIN header: the call never goes through the server');
});

test('T4b remembered port is probed first on the next page load', async () => {
  const network = createNetwork({ helperPorts: [8771] });
  const storage = createStorage({ [HelperStoredPortKey]: '8771' });
  const transport = createTransport('lan-camera.duckdns.org', network, { storage });
  await transport.detect();
  assert.equal(network.calls[0], 'http://127.0.0.1:8771/health');
  assert.equal(transport.port, 8771);
});

test('T4c remote server and no helper installed: reports none, never throws, and does not rescan every call', async () => {
  const network = createNetwork({});
  let clock = 1000000;
  const transport = createTransport('lan-camera.duckdns.org', network, { now: () => clock });

  const first = await transport.detect();
  assert.equal(first.mode, HelperMode.None);
  const afterFirst = network.calls.length;
  assert.ok(afterFirst >= 21, 'first detection scans the whole helper port range');

  clock += 1000;
  const second = await transport.detect();
  assert.equal(second.mode, HelperMode.None);
  assert.ok(network.calls.length - afterFirst <= 4, 'second detection within the cooldown only re-checks the likely ports');

  clock += 25000;
  await transport.detect();
  assert.ok(network.calls.length - afterFirst > 20, 'after the cooldown the range is scanned again');
});

test('T4d a non-helper service on a helper port is not mistaken for the helper', async () => {
  const network = createNetwork({ otherServicePorts: [8765, 8766] });
  const transport = createTransport('lan-camera.duckdns.org', network);
  const route = await transport.detect();
  assert.equal(route.mode, HelperMode.None);
});

test('T3 server on the same PC but browser blocks http://127.0.0.1: falls back to the server proxy with the PIN', async () => {
  const network = createNetwork({ blockLoopback: true, serverProxyOk: true });
  const transport = createTransport('abc123.share.zrok.io', network);
  const route = await transport.detect();
  assert.equal(route.mode, HelperMode.Proxy);
  assert.equal(transport.httpUrl('/screen/start'), '/api/helper/screen/start');
  assert.equal(transport.fetchMode(), 'same-origin');
  assert.equal(transport.headers(true)['X-Access-Pin'], 'pin-1');
});

test('T2 LAN IP page prefers the browser-local helper even when the server could also proxy', async () => {
  const network = createNetwork({ helperPorts: [8765], serverProxyOk: true });
  const transport = createTransport('192.168.1.50', network);
  const route = await transport.detect();
  assert.equal(route.mode, HelperMode.Direct);
});

test('a direct route that stops answering is dropped and re-detected', async () => {
  let helperUp = true;
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    if (url === 'http://127.0.0.1:8765/health') {
      if (helperUp) {
        return { ok: true, json: async () => HelperHealth };
      }
      throw new TypeError('connection refused');
    }
    if (url === '/api/helper/health') {
      return { ok: false, json: async () => ({}) };
    }
    throw new TypeError('connection refused');
  };
  const transport = new HelperTransport({ hostname: 'lan-camera.duckdns.org', fetchFn, probeTimeoutMs: 100 });

  assert.equal((await transport.detect()).mode, HelperMode.Direct);
  helperUp = false;
  assert.equal((await transport.detect({ force: true })).mode, HelperMode.None);
  helperUp = true;
  assert.equal((await transport.detect()).mode, HelperMode.Direct);
});

test('concurrent detect() calls share one probe run', async () => {
  const network = createNetwork({ helperPorts: [8765] });
  const transport = createTransport('lan-camera.duckdns.org', network);
  const [a, b] = await Promise.all([transport.detect(), transport.detect()]);
  assert.equal(a, b);
  assert.equal(network.calls.filter((url) => url === 'http://127.0.0.1:8765/health').length, 1);
});

test('server relay is only allowed when the server shares the PC with the helper', async () => {
  const loopback = createTransport('localhost', createNetwork({ helperPorts: [8765] }));
  assert.equal(loopback.canRelayThroughServer(), false, 'unknown until the server says it has a helper bridge');
  loopback.markServerColocated(true);
  assert.equal(loopback.canRelayThroughServer(), true);

  const remote = createTransport('lan-camera.duckdns.org', createNetwork({ helperPorts: [8765] }));
  await remote.detect();
  assert.equal(remote.canRelayThroughServer(), false, 'input relayed through a remote server would be lost');

  remote.markServerColocated(true); // e.g. a zrok tunnel to a server on this PC, verified by instanceId
  assert.equal(remote.canRelayThroughServer(), true);

  const proxied = createTransport('abc.share.zrok.io', createNetwork({ blockLoopback: true, serverProxyOk: true }));
  await proxied.detect();
  assert.equal(proxied.canRelayThroughServer(), true);
});

test('helper that has not allowed this site is detected, can be asked, and old helpers are treated as open', async () => {
  let authorizedNow = false;
  const posts = [];
  const fetchFn = async (url, init = {}) => {
    if (url === 'http://127.0.0.1:8765/health') {
      return { ok: true, json: async () => ({ status: 'ok', running: true, heldKeys: 0, authorized: authorizedNow }) };
    }
    if (url === 'http://127.0.0.1:8765/authorize' && init.method === 'POST') {
      posts.push(url);
      authorizedNow = true;
      return { ok: true, json: async () => ({ success: true, authorized: true }) };
    }
    throw new TypeError('refused');
  };
  const transport = new HelperTransport({ hostname: 'lan-camera.duckdns.org', fetchFn, probeTimeoutMs: 100 });

  const before = await transport.detect();
  assert.equal(before.mode, HelperMode.Direct);
  assert.equal(before.authorized, false, 'helper reports the site is not allowed yet');

  const outcome = await transport.authorize();
  assert.equal(outcome.authorized, true);
  assert.equal(posts.length, 1);
  assert.equal((await transport.detect()).authorized, true, 'health now reports the site as allowed');

  const legacy = createTransport('localhost', createNetwork({ helperPorts: [8765] }));
  assert.equal((await legacy.detect()).authorized, true, 'a helper without the field is assumed open');
});

test('refused authorization stays refused and an unreachable helper is reported', async () => {
  const denied = new HelperTransport({
    hostname: 'x.example.org',
    probeTimeoutMs: 100,
    fetchFn: async (url) => {
      if (url.endsWith('/health')) {
        return { ok: true, json: async () => ({ status: 'ok', running: true, heldKeys: 0, authorized: false }) };
      }
      return { ok: false, json: async () => ({ success: false, authorized: false, error: 'denied' }) };
    }
  });
  await denied.detect();
  assert.deepEqual(await denied.authorize(), { authorized: false, unreachable: false });

  const gone = new HelperTransport({ hostname: 'x.example.org', probeTimeoutMs: 100, fetchFn: async () => { throw new TypeError('down'); } });
  gone.mode = HelperMode.Direct;
  assert.deepEqual(await gone.authorize(), { authorized: false, unreachable: true });
});
