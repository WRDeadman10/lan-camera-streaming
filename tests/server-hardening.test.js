/**
 * @file server-hardening.test.js
 * Regression tests for bugs found by the full audit (static file traversal, control credentials, rate limiting,
 * room switching, reconnect state, .env precedence).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { io as Client } from 'socket.io-client';
import { loadConfig, loadEnvFile } from '../src/server/config.js';
import { Logger } from '../src/server/logger.js';
import { createServer } from '../src/server/server.js';
import { setupSignaling } from '../src/server/signaling.js';
import { RoomManager } from '../src/server/room-manager.js';

async function startApp(env = {}) {
  const config = loadConfig({ PORT: '3060', ACCESS_PIN: 'testpin123', ...env });
  config.controlAuthFilePath = path.join(os.tmpdir(), `test-hardening-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const logger = new Logger('error');
  const { httpServer } = createServer(config, logger);
  const signaling = setupSignaling(httpServer, config, logger);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  return { config, httpServer, signaling, port, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopApp(app, clients = []) {
  for (const client of clients) {
    client.close();
  }
  app.signaling.io.close();
  app.signaling.controlBridge.disconnect();
  await new Promise((resolve) => app.httpServer.close(resolve));
}

function connect(baseUrl, options = {}) {
  const client = Client(baseUrl, { forceNew: true, ...options });
  return new Promise((resolve) => client.on('connect', () => resolve(client)));
}

const emitAck = (client, event, payload) => new Promise((resolve) => client.emit(event, payload, resolve));

/** Raw HTTP request with an un-normalised path (fetch() would collapse "..") */
function rawGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
    });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
}

test('static catch-all cannot be walked out of public/ with ".." (arbitrary file read)', async () => {
  const app = await startApp();
  try {
    for (const rawPath of ['/../../package.json', '/../package.json', '/..%2f..%2fpackage.json', '/../../.git/config', '/%2e%2e/%2e%2e/package.json']) {
      const response = await rawGet(app.port, rawPath);
      assert.doesNotMatch(response, /"name":\s*"lan-camera-streaming"/, `${rawPath} must not expose package.json`);
      assert.doesNotMatch(response, /\[core\]/, `${rawPath} must not expose .git/config`);
    }
    const page = await rawGet(app.port, '/sender');
    assert.match(page, /HTTP\/1\.1 200/, 'real pages still load');
  } finally {
    await stopApp(app);
  }
});

test('join throttle is keyed by address, not by room: rotating room names does not reset it', async () => {
  const app = await startApp();
  const client = await connect(app.baseUrl);
  try {
    for (let i = 0; i < 5; i += 1) {
      const res = await emitAck(client, 'room:join', { roomId: `guess-room-${i}`, role: 'viewer', pin: 'wrong' });
      assert.equal(res.success, false);
    }
    const blocked = await emitAck(client, 'room:join', { roomId: 'yet-another-room', role: 'viewer', pin: 'testpin123' });
    assert.equal(blocked.success, false);
    assert.match(blocked.error, /Too many failed attempts/);
  } finally {
    await stopApp(app, [client]);
  }
});

test('"room busy" is not a brute-force attempt and never locks a client out', async () => {
  const app = await startApp();
  const owner = await connect(app.baseUrl);
  const second = await connect(app.baseUrl);
  try {
    assert.equal((await emitAck(owner, 'room:join', { roomId: 'busy-room', role: 'sender', pin: 'testpin123' })).success, true);
    for (let i = 0; i < 8; i += 1) {
      const res = await emitAck(second, 'room:join', { roomId: 'busy-room', role: 'sender', pin: 'testpin123' });
      assert.equal(res.code, 'SENDER_BUSY');
    }
    const viewer = await emitAck(second, 'room:join', { roomId: 'busy-room', role: 'viewer', pin: 'testpin123' });
    assert.equal(viewer.success, true, 'a correct PIN is still accepted after many busy rejections');
  } finally {
    await stopApp(app, [owner, second]);
  }
});

test('TRUST_PROXY uses the right-most X-Forwarded-For hop, so a spoofed left entry cannot dodge the limit', async () => {
  const app = await startApp({ TRUST_PROXY: 'true' });
  const clients = [];
  try {
    for (let i = 0; i < 5; i += 1) {
      const client = await connect(app.baseUrl, { extraHeaders: { 'x-forwarded-for': `10.9.9.${i}, 203.0.113.7` } });
      clients.push(client);
      await emitAck(client, 'room:join', { roomId: 'xff-room', role: 'viewer', pin: 'wrong' });
    }
    const sixth = await connect(app.baseUrl, { extraHeaders: { 'x-forwarded-for': '10.9.9.200, 203.0.113.7' } });
    clients.push(sixth);
    const res = await emitAck(sixth, 'room:join', { roomId: 'xff-room', role: 'viewer', pin: 'testpin123' });
    assert.match(res.error || '', /Too many failed attempts/);
  } finally {
    await stopApp(app, clients);
  }
});

test('a refused join does not eject the socket from the room it is already in', () => {
  const rooms = new RoomManager('pin-1234');
  assert.equal(rooms.createOrJoinRoom('room-a', 'sender', 's1', 'pin-1234').success, true);
  assert.equal(rooms.createOrJoinRoom('room-b', 'sender', 's2', 'pin-1234').success, true);
  assert.equal(rooms.createOrJoinRoom('room-a', 'viewer', 'v1', 'pin-1234').success, true);

  const refused = rooms.createOrJoinRoom('room-b', 'sender', 'v1', 'pin-1234');
  assert.equal(refused.code, 'SENDER_BUSY');
  assert.deepEqual(rooms.getMembership('v1'), { roomId: 'room-a', role: 'viewer', mediaMode: 'webrtc' });
  assert.equal(rooms.getRoom('room-a').viewerSocketIds.has('v1'), true);

  const mismatch = rooms.createOrJoinRoom('room-b', 'viewer', 'v1', 'pin-1234', 'tunnel-relay');
  assert.equal(mismatch.success, false);
  assert.equal(rooms.getMembership('v1').roomId, 'room-a');
});

test('moving to another room reports the previous membership and leaves the old room', () => {
  const rooms = new RoomManager('pin-1234');
  rooms.createOrJoinRoom('room-a', 'sender', 's1', 'pin-1234');
  rooms.createOrJoinRoom('room-a', 'viewer', 'v1', 'pin-1234');
  rooms.createOrJoinRoom('room-b', 'sender', 's2', 'pin-1234');

  const moved = rooms.createOrJoinRoom('room-b', 'viewer', 'v1', 'pin-1234');
  assert.equal(moved.success, true);
  assert.equal(moved.previousMembership.roomId, 'room-a');
  assert.equal(rooms.getRoom('room-a').viewerSocketIds.has('v1'), false);
  assert.equal(rooms.getRoom('room-b').viewerSocketIds.has('v1'), true);

  // Re-joining the same room in the same role is idempotent and reports no previous membership.
  const again = rooms.createOrJoinRoom('room-b', 'viewer', 'v1', 'pin-1234');
  assert.equal(again.success, true);
  assert.equal(again.previousMembership, null);
});

test('switching rooms over the socket notifies the old room and stops delivering its events', async () => {
  const app = await startApp();
  const senderA = await connect(app.baseUrl);
  const senderB = await connect(app.baseUrl);
  const viewer = await connect(app.baseUrl);
  try {
    await emitAck(senderA, 'room:join', { roomId: 'switch-a', role: 'sender', pin: 'testpin123' });
    await emitAck(senderB, 'room:join', { roomId: 'switch-b', role: 'sender', pin: 'testpin123' });
    await emitAck(viewer, 'room:join', { roomId: 'switch-a', role: 'viewer', pin: 'testpin123' });

    const left = new Promise((resolve) => senderA.once('peer:left', resolve));
    const joinB = await emitAck(viewer, 'room:join', { roomId: 'switch-b', role: 'viewer', pin: 'testpin123' });
    assert.equal(joinB.success, true);
    assert.equal((await left).peerId, viewer.id);
    assert.equal(app.signaling.io.sockets.adapter.rooms.get('switch-a')?.has(viewer.id) ?? false, false, 'socket.io room membership is dropped too');
  } finally {
    await stopApp(app, [senderA, senderB, viewer]);
  }
});

test('control credentials: a viewer cannot use the shared PIN to enable control or read the session PIN', async () => {
  const app = await startApp();
  const sender = await connect(app.baseUrl);
  const viewer = await connect(app.baseUrl);
  try {
    await emitAck(sender, 'room:join', { roomId: 'cred-room', role: 'sender', pin: 'testpin123' });
    await emitAck(viewer, 'room:join', { roomId: 'cred-room', role: 'viewer', pin: 'testpin123' });

    const viewerEnable = await emitAck(viewer, 'control:enable', { roomId: 'cred-room', enabled: true, pin: 'testpin123' });
    assert.equal(viewerEnable.success, false);
    assert.equal(viewerEnable.sessionPin, undefined);

    const viewerSetPassword = await emitAck(viewer, 'control:password:set', { password: 'hijacked-pass', pin: 'testpin123' });
    assert.equal(viewerSetPassword.success, false);
    assert.equal(app.signaling.remoteControlManager.hasPermanentPassword(), false);

    const viewerRegenerate = await emitAck(viewer, 'control:pin:regenerate', { roomId: 'cred-room', pin: 'testpin123' });
    assert.equal(viewerRegenerate.success, false);

    const senderEnable = await emitAck(sender, 'control:enable', { roomId: 'cred-room', enabled: true });
    assert.equal(senderEnable.success, true);
    assert.match(senderEnable.sessionPin, /^\d{6}$/, 'the room sender still receives the session PIN');
  } finally {
    await stopApp(app, [sender, viewer]);
  }
});

test('control:enable before joining works with the access PIN but never reveals the session PIN', async () => {
  const app = await startApp();
  const sender = await connect(app.baseUrl);
  try {
    const early = await emitAck(sender, 'control:enable', { roomId: 'early-room', enabled: true, pin: 'testpin123' });
    assert.equal(early.success, true);
    assert.equal(early.sessionPin, null);

    const join = await emitAck(sender, 'room:join', { roomId: 'early-room', role: 'sender', pin: 'testpin123' });
    assert.equal(join.controlState.enabled, true);
    assert.match(join.controlState.sessionPin, /^\d{6}$/, 'the host gets the PIN in the join acknowledgement');
  } finally {
    await stopApp(app, [sender]);
  }
});

test('a reconnecting sender keeps the control session PIN and the active controller', async () => {
  const app = await startApp();
  const sender = await connect(app.baseUrl);
  const viewer = await connect(app.baseUrl);
  let reconnected = null;
  try {
    const join = await emitAck(sender, 'room:join', { roomId: 'recon-room', role: 'sender', pin: 'testpin123' });
    await emitAck(viewer, 'room:join', { roomId: 'recon-room', role: 'viewer', pin: 'testpin123' });
    const enabled = await emitAck(sender, 'control:enable', { roomId: 'recon-room', enabled: true });
    const lease = await emitAck(viewer, 'control:request-lease', { roomId: 'recon-room', credential: enabled.sessionPin });
    assert.equal(lease.success, true);

    reconnected = await connect(app.baseUrl);
    const rejoin = await emitAck(reconnected, 'room:join', {
      roomId: 'recon-room', role: 'sender', pin: 'testpin123', reconnect: true, senderToken: join.senderToken
    });
    assert.equal(rejoin.success, true);
    assert.equal(rejoin.controlState.sessionPin, enabled.sessionPin, 'session PIN survives the reconnect');
    assert.equal(rejoin.controlState.hasController, true, 'the viewer keeps its control lease');
    assert.equal(app.signaling.remoteControlManager.isController('recon-room', viewer.id), true);
  } finally {
    await stopApp(app, [sender, viewer, reconnected].filter(Boolean));
  }
});

test('a remote controller cannot send host safety commands (emergency stop reset) through the signaling fallback', async () => {
  const app = await startApp();
  const sender = await connect(app.baseUrl);
  const viewer = await connect(app.baseUrl);
  try {
    await emitAck(sender, 'room:join', { roomId: 'safe-room', role: 'sender', pin: 'testpin123' });
    await emitAck(viewer, 'room:join', { roomId: 'safe-room', role: 'viewer', pin: 'testpin123' });
    const enabled = await emitAck(sender, 'control:enable', { roomId: 'safe-room', enabled: true });
    await emitAck(viewer, 'control:request-lease', { roomId: 'safe-room', credential: enabled.sessionPin });

    const relayed = [];
    sender.on('control:input', (payload) => relayed.push(payload.event.type));
    viewer.emit('control:input', { roomId: 'safe-room', event: { type: 'reset_emergency_stop' } });
    viewer.emit('control:input', { roomId: 'safe-room', event: { type: 'text', text: 'x'.repeat(5000) } });
    viewer.emit('control:input', { roomId: 'safe-room', event: { type: 'mouse_click', button: 'left' } });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(relayed, ['mouse_click']);
  } finally {
    await stopApp(app, [sender, viewer]);
  }
});

test('last member leaving frees chat history, tunnel and control state of the room', async () => {
  const app = await startApp();
  const sender = await connect(app.baseUrl);
  const viewer = await connect(app.baseUrl);
  try {
    await emitAck(sender, 'room:join', { roomId: 'free-room', role: 'sender', pin: 'testpin123' });
    await emitAck(viewer, 'room:join', { roomId: 'free-room', role: 'viewer', pin: 'testpin123' });
    await emitAck(sender, 'control:enable', { roomId: 'free-room', enabled: true });
    app.signaling.roomChatHistories.set('free-room', [{ id: 'm1' }]);

    sender.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    viewer.close();
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.equal(app.signaling.roomManager.getRoom('free-room'), null);
    assert.equal(app.signaling.roomChatHistories.has('free-room'), false);
    assert.equal(app.signaling.remoteControlManager.rooms.has('free-room'), false);
  } finally {
    await stopApp(app, []);
  }
});

test('vcam bridge-frame rejects bodies that are not a JPEG or a correctly sized raw frame', async () => {
  const app = await startApp();
  try {
    const post = (query, body, type) => fetch(`${app.baseUrl}/api/vcam/bridge-frame?${query}&pin=testpin123`, {
      method: 'POST', headers: { 'Content-Type': type }, body
    });
    assert.equal((await post('room=vc-room', Buffer.from('not a jpeg at all'), 'image/jpeg')).status, 400);
    assert.equal((await post('room=vc-room&format=raw&w=4&h=4', Buffer.alloc(10), 'application/octet-stream')).status, 400);
    const jpeg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(64), Buffer.from([0xFF, 0xD9])]);
    assert.equal((await post('room=vc-room', jpeg, 'image/jpeg')).status, 200);
  } finally {
    await stopApp(app);
  }
});

test('real environment variables win over a discovered .env file; an explicit --env file overrides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'envtest-'));
  const file = path.join(dir, 'custom.env');
  fs.writeFileSync(file, 'ACCESS_PIN=from-file\nPORT=5555\n', 'utf8');
  try {
    const explicitTarget = { ACCESS_PIN: 'from-shell' };
    loadEnvFile(file, { targetEnv: explicitTarget });
    assert.equal(explicitTarget.ACCESS_PIN, 'from-file', 'an explicitly named env file is a deliberate override');

    const previousCwd = process.cwd();
    fs.copyFileSync(file, path.join(dir, '.env'));
    process.chdir(dir);
    try {
      const discoveredTarget = { ACCESS_PIN: 'from-systemd' };
      loadEnvFile(null, { targetEnv: discoveredTarget, createIfMissing: false });
      assert.equal(discoveredTarget.ACCESS_PIN, 'from-systemd', 'systemd/docker/shell values are not clobbered');
      assert.equal(discoveredTarget.PORT, '5555', 'keys that are not set yet are filled from .env');
    } finally {
      process.chdir(previousCwd);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
