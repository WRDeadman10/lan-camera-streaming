/**
 * @file hosted-topology.test.js
 * Server behaviour when it runs on a different machine than its users (cloud VM) versus next to the helper.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { io as Client } from 'socket.io-client';
import { loadConfig } from '../src/server/config.js';
import { Logger } from '../src/server/logger.js';
import { createServer } from '../src/server/server.js';
import { setupSignaling } from '../src/server/signaling.js';

async function startApp(env) {
  const tmpAuthFile = path.join(os.tmpdir(), `test-hosted-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const config = loadConfig({ PORT: '3050', ACCESS_PIN: 'testpin123', ...env });
  config.controlAuthFilePath = tmpAuthFile;
  const logger = new Logger('error');
  const { httpServer } = createServer(config, logger);
  const signaling = setupSignaling(httpServer, config, logger);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
  return { config, httpServer, signaling, baseUrl };
}

async function stopApp(app) {
  app.signaling.io.close();
  app.signaling.controlBridge.disconnect();
  await new Promise((resolve) => app.httpServer.close(resolve));
}

test('config: HOSTED and ENABLE_CONTROL_BRIDGE flags', () => {
  assert.equal(loadConfig({}).hosted, false);
  assert.equal(loadConfig({ HOSTED: 'true' }).hosted, true);
  assert.equal(loadConfig({ ENABLE_CONTROL_BRIDGE: 'false' }).enableControlBridge, false);
  assert.equal(loadConfig({ ENABLE_CONTROL_BRIDGE: 'true' }).enableControlBridge, true);
  assert.equal(loadConfig({}).enableControlBridge, false, 'the server-side helper relay is opt-in');
  assert.equal(loadConfig({ HOSTED: 'true' }).trustProxy, true, 'a hosted server sits behind a reverse proxy');
  assert.equal(loadConfig({ HOSTED: 'true', TRUST_PROXY: 'false' }).trustProxy, false, 'explicit setting wins');
  assert.equal(loadConfig({ HOSTED: 'true' }).enableRtsp, false);
  assert.equal(loadConfig({ HOSTED: 'true' }).enableMdns, false);
  assert.equal(loadConfig({}).enableRtsp, true);
});

test('hosted server: helper proxy answers 503 immediately instead of dialing its own loopback', async () => {
  const app = await startApp({ HOSTED: 'true' });
  try {
    const health = await fetch(`${app.baseUrl}/api/helper/health`);
    assert.equal(health.status, 503);
    const body = await health.json();
    assert.equal(body.running, false);
    assert.match(body.reason, /helper/i);

    const start = await fetch(`${app.baseUrl}/api/helper/screen/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Access-Pin': 'testpin123' },
      body: JSON.stringify({ roomId: 'r' })
    });
    assert.equal(start.status, 503);
  } finally {
    await stopApp(app);
  }
});

test('hosted server: network-info says hosted and /health carries the same instanceId', async () => {
  const app = await startApp({ HOSTED: 'true' });
  try {
    const info = await (await fetch(`${app.baseUrl}/api/network-info`)).json();
    const health = await (await fetch(`${app.baseUrl}/health`)).json();
    assert.equal(info.hosted, true);
    assert.match(info.instanceId, /^[0-9a-f-]{36}$/);
    assert.equal(health.instanceId, info.instanceId);
  } finally {
    await stopApp(app);
  }
});

test('two server processes never share an instanceId', async () => {
  const a = await startApp({});
  const b = await startApp({});
  try {
    const idA = (await (await fetch(`${a.baseUrl}/health`)).json()).instanceId;
    const idB = (await (await fetch(`${b.baseUrl}/health`)).json()).instanceId;
    assert.notEqual(idA, idB);
  } finally {
    await stopApp(a);
    await stopApp(b);
  }
});

/**
 * Join a sender and a viewer, enable control and grant the viewer the lease.
 */
async function setupControlledRoom(baseUrl, roomId) {
  const sender = Client(baseUrl);
  const viewer = Client(baseUrl);
  await Promise.all([
    new Promise((resolve) => sender.on('connect', resolve)),
    new Promise((resolve) => viewer.on('connect', resolve))
  ]);
  const emitAck = (client, event, payload) => new Promise((resolve) => client.emit(event, payload, resolve));
  assert.equal((await emitAck(sender, 'room:join', { roomId, role: 'sender', pin: 'testpin123' })).success, true);
  assert.equal((await emitAck(viewer, 'room:join', { roomId, role: 'viewer', pin: 'testpin123' })).success, true);
  const enabled = await emitAck(sender, 'control:enable', { roomId, enabled: true });
  assert.equal(enabled.success, true);
  const lease = await emitAck(viewer, 'control:request-lease', { roomId, credential: enabled.sessionPin });
  assert.equal(lease.success, true);
  return { sender, viewer };
}

test('hosted server: viewer input fallback is relayed to the sender page (which owns the helper) and not marked injected', async () => {
  const app = await startApp({ HOSTED: 'true', ENABLE_CONTROL_BRIDGE: 'false' });
  const { sender, viewer } = await setupControlledRoom(app.baseUrl, 'hosted-room');
  try {
    const received = new Promise((resolve) => sender.once('control:input', resolve));
    viewer.emit('control:input', { roomId: 'hosted-room', event: { type: 'mouse_move', x: 0.5, y: 0.5 } });
    const payload = await received;
    assert.equal(payload.event.type, 'mouse_move');
    assert.equal(payload.controllerId, viewer.id);
    assert.equal(payload.injected, false, 'nothing was delivered by the server, the sender page must forward it');
  } finally {
    sender.close();
    viewer.close();
    await stopApp(app);
  }
});

test('co-located helper: server injects once and tells the sender page not to replay the event', async () => {
  const injectedLines = [];
  const fakeHelper = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) {
          injectedLines.push(JSON.parse(line));
        }
      }
    });
  });
  await new Promise((resolve) => fakeHelper.listen(0, '127.0.0.1', resolve));
  const helperPort = fakeHelper.address().port;

  const app = await startApp({ ENABLE_CONTROL_BRIDGE: 'true', CONTROL_HELPER_PORT: String(helperPort) });
  const { sender, viewer } = await setupControlledRoom(app.baseUrl, 'colocated-room');
  try {
    await app.signaling.controlBridge.connect();
    const received = new Promise((resolve) => sender.once('control:input', resolve));
    viewer.emit('control:input', { roomId: 'colocated-room', event: { type: 'mouse_click', button: 'left' } });
    const payload = await received;
    assert.equal(payload.injected, true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(injectedLines.filter((entry) => entry.type === 'mouse_click').length, 1, 'exactly one click reaches the helper');
  } finally {
    sender.close();
    viewer.close();
    await stopApp(app);
    await new Promise((resolve) => fakeHelper.close(resolve));
  }
});
