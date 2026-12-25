/**
 * @file remote-control-flow.test.js
 * Remote control on a real server while connections are replaced, cameras are switched and the helper comes and goes.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { io as Client } from 'socket.io-client';
import { loadConfig } from '../src/server/config.js';
import { ControlBridge, resolveHelperPort } from '../src/server/control-bridge.js';
import { Logger } from '../src/server/logger.js';
import { createServer } from '../src/server/server.js';
import { setupSignaling } from '../src/server/signaling.js';

const AccessPin = 'controlflow1';

async function withApp(run, env = {}) {
  const config = loadConfig({ PORT: '3071', ACCESS_PIN: AccessPin, ENABLE_MDNS: 'false', ENABLE_RTSP: 'false', ENABLE_VCAM_SHM_BRIDGE: 'false', ...env });
  config.controlAuthFilePath = path.join(os.tmpdir(), `test-control-flow-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const logger = new Logger('error');
  const { httpServer } = createServer(config, logger);
  const signaling = setupSignaling(httpServer, config, logger);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
  const clients = [];
  const connect = () => new Promise((resolve) => {
    const client = Client(baseUrl, { forceNew: true, transports: ['websocket'], reconnection: false });
    clients.push(client);
    client.on('connect', () => resolve(client));
  });
  try {
    await run({ signaling, connect, baseUrl });
  } finally {
    for (const client of clients) {
      client.close();
    }
    signaling.io.close();
    signaling.controlBridge.disconnect();
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

const emitAck = (client, event, payload) => new Promise((resolve) => client.emit(event, payload, resolve));
const nextEvent = (client, event) => new Promise((resolve) => client.once(event, resolve));
const join = (client, roomId, role, extra = {}) => emitAck(client, 'room:join', { roomId, role, pin: AccessPin, ...extra });
const requestLease = (client, roomId, credential, controllerToken) => emitAck(client, 'control:request-lease', { roomId, credential, controllerToken });

function record(client, event) {
  const received = [];
  client.on(event, (payload) => received.push(payload));
  return received;
}

/** Everything the clients sent before has been handled, and what the server sent them because of it has arrived. */
async function settle(...clients) {
  for (let round = 0; round < 2; round += 1) {
    for (const client of clients) {
      await new Promise((resolve) => client.emit('control:password:has', resolve));
    }
  }
}

async function startControlledRoom(connect, roomId) {
  const [sender, viewer] = await Promise.all([connect(), connect()]);
  const senderJoin = await join(sender, roomId, 'sender');
  await join(viewer, roomId, 'viewer');
  const { sessionPin } = await emitAck(sender, 'control:enable', { roomId, enabled: true });
  const lease = await requestLease(viewer, roomId, sessionPin);
  assert.equal(lease.success, true);
  await settle(sender, viewer);
  return { sender, viewer, sessionPin, lease, senderToken: senderJoin.senderToken };
}

async function startFakeHelper(port = 0) {
  const received = [];
  const sockets = new Set();
  let connectionCount = 0;
  const server = net.createServer((socket) => {
    connectionCount += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      received.push(...chunk.toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    received,
    port: server.address().port,
    getConnectionCount: () => connectionCount,
    waitFor: async (count) => {
      while (received.length < count) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    stop: () => new Promise((resolve) => {
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close(resolve);
    })
  };
}

test('the token moves the lease to a new connection while the server still lists the dead one', async () => {
  await withApp(async ({ signaling, connect }) => {
    const { sender, viewer, lease } = await startControlledRoom(connect, 'ghost-room');
    const returned = await connect();
    await join(returned, 'ghost-room', 'viewer');

    const guess = await requestLease(returned, 'ghost-room', '', `${lease.controllerToken.slice(0, -1)}x`);
    assert.equal(guess.success, false);
    assert.match(guess.error, /Another viewer is currently controlling/);

    const joined = nextEvent(sender, 'control:controller-joined');
    const resumed = await requestLease(returned, 'ghost-room', '', lease.controllerToken);
    assert.equal(resumed.success, true);
    assert.equal(resumed.reconnected, true);
    assert.equal((await joined).controllerId, returned.id);

    const left = nextEvent(sender, 'peer:left');
    viewer.close();
    await left;
    assert.equal(signaling.remoteControlManager.isController('ghost-room', returned.id), true, 'the late goodbye of the old connection changes nothing');
  });
});

test('hand-over: the background service replaces the page and the viewer stays in control', async () => {
  await withApp(async ({ connect }) => {
    const { sender: page, viewer, sessionPin, senderToken } = await startControlledRoom(connect, 'handover-room');
    const revoked = record(viewer, 'control:revoked');
    const evicted = nextEvent(page, 'sender:evicted');
    const left = nextEvent(viewer, 'peer:left');
    const announced = nextEvent(viewer, 'control:state');

    const service = await connect();
    const ack = await join(service, 'handover-room', 'sender', { reconnect: true, senderToken });
    assert.equal(ack.success, true);
    assert.equal(ack.senderToken, senderToken);
    assert.equal(ack.controlState.enabled, true);
    assert.equal(ack.controlState.sessionPin, sessionPin);
    assert.equal(ack.controlState.controllerId, viewer.id);
    assert.equal((await evicted).replacedBy, service.id);
    assert.equal((await left).replaced, true);
    const state = await announced;
    assert.equal(state.enabled, true, 'the viewer page must not stay on "Off on sender"');
    assert.equal(state.controllerId, viewer.id);

    const input = nextEvent(service, 'control:input');
    viewer.emit('control:input', { roomId: 'handover-room', event: { type: 'mouse_click', button: 'left' } });
    assert.equal((await input).controllerId, viewer.id);
    assert.deepEqual(revoked, []);
  });
});

test('studio: remote control belongs to the live camera only and ends when the camera is switched', async () => {
  await withApp(async ({ signaling, connect }) => {
    const [live, other, viewer] = await Promise.all([connect(), connect(), connect()]);
    await join(live, 'studio-control', 'studio-sender');
    await join(other, 'studio-control', 'studio-sender');
    await join(viewer, 'studio-control', 'viewer');
    const otherStates = record(other, 'control:state');

    const { sessionPin } = await emitAck(live, 'control:enable', { roomId: 'studio-control', enabled: true });
    for (const [event, payload] of [['control:enable', { enabled: false }], ['control:revoke', {}], ['control:pin:regenerate', {}]]) {
      assert.equal((await emitAck(other, event, { roomId: 'studio-control', ...payload })).success, false, event);
    }
    assert.equal((await requestLease(viewer, 'studio-control', sessionPin)).success, true);
    await settle(live, other, viewer);
    assert.deepEqual(otherStates.filter((state) => state.enabled), [], 'the other PC must not show itself as controlled');

    const late = await connect();
    const lateJoin = await join(late, 'studio-control', 'studio-sender');
    assert.equal(lateJoin.controlState.enabled, false);
    assert.equal(lateJoin.controlState.sessionPin, null, 'the Control PIN of another PC is none of its business');

    const revoked = nextEvent(viewer, 'control:revoked');
    const liveStates = record(live, 'control:state');
    viewer.emit('studio:switch', { cameraId: other.id });
    assert.equal((await revoked).reason, 'camera_switched');
    await settle(live, other, viewer);
    assert.equal(liveStates.at(-1).enabled, false);
    assert.equal(otherStates.at(-1).enabled, false);
    assert.equal(signaling.remoteControlManager.getSenderSocketId('studio-control'), other.id);
    assert.equal((await emitAck(live, 'control:enable', { roomId: 'studio-control', enabled: true })).success, false);
    assert.equal((await emitAck(other, 'control:enable', { roomId: 'studio-control', enabled: true })).success, true);
  });
});

test('a sender cannot revoke the controller of another room', async () => {
  await withApp(async ({ signaling, connect }) => {
    const { viewer } = await startControlledRoom(connect, 'victim-room');
    const stranger = await connect();
    await join(stranger, 'stranger-room', 'sender');
    assert.equal((await emitAck(stranger, 'control:revoke', { roomId: 'victim-room' })).success, false);
    assert.equal(signaling.remoteControlManager.isController('victim-room', viewer.id), true);
  });
});

test('"helper not answering" goes from the live sender to its controller only', async () => {
  await withApp(async ({ connect }) => {
    const { sender, viewer } = await startControlledRoom(connect, 'helper-room');
    const [watcher, stranger] = await Promise.all([connect(), connect()]);
    await join(watcher, 'helper-room', 'viewer');
    await join(stranger, 'other-room', 'sender');
    const atController = record(viewer, 'control:helper-state');
    const atWatcher = record(watcher, 'control:helper-state');

    stranger.emit('control:helper-state', { roomId: 'helper-room', available: false });
    watcher.emit('control:helper-state', { roomId: 'helper-room', available: false });
    sender.emit('control:helper-state', { roomId: 'helper-room', available: 'no' });
    sender.emit('control:helper-state', null);
    sender.emit('control:helper-state', { roomId: 'helper-room', available: false, extra: 'x' });
    await settle(stranger, watcher, sender, viewer);
    assert.deepEqual(atController, [{ available: false }]);
    assert.deepEqual(atWatcher, []);
  });
});

test('a controller cannot reach the emergency stop, not even inside an allowed event', async () => {
  await withApp(async ({ connect, baseUrl }) => {
    const { sender, viewer } = await startControlledRoom(connect, 'stop-room');
    const inputs = record(sender, 'control:input');
    viewer.emit('control:input', { roomId: 'stop-room', event: { type: 'reset_emergency_stop' } });
    viewer.emit('control:input', { roomId: 'stop-room', event: { a: { type: 'reset_emergency_stop' }, type: 'text', text: 'hi' } });
    await settle(viewer, sender);
    assert.deepEqual(inputs.map((input) => input.event), [{ type: 'text', text: 'hi' }]);

    for (const body of [{ type: 'reset_emergency_stop' }, { a: { type: 'reset_emergency_stop' }, type: 'mouse_move' }]) {
      const refused = await fetch(`${baseUrl}/api/helper/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Access-Pin': AccessPin },
        body: JSON.stringify(body)
      });
      assert.equal(refused.status, 403, 'every viewer knows the access PIN');
    }
  });
});

test('a sender page can lift held keys through the server after control was switched off, and nothing else', async () => {
  const helper = await startFakeHelper();
  try {
    await withApp(async ({ connect }) => {
      const { sender } = await startControlledRoom(connect, 'relay-room');
      sender.emit('control:local-input', { type: 'reset_emergency_stop' });
      sender.emit('control:local-input', { type: 'key_down', code: 'ShiftLeft' });
      await helper.waitFor(1);
      assert.deepEqual(helper.received.splice(0), [{ type: 'key_down', code: 'ShiftLeft' }]);

      await emitAck(sender, 'control:enable', { roomId: 'relay-room', enabled: false });
      sender.emit('control:local-input', { type: 'key_down', code: 'KeyA' });
      sender.emit('control:local-input', { type: 'release_all' });
      await helper.waitFor(2);
      assert.deepEqual(helper.received, [{ type: 'release_all' }, { type: 'release_all' }], 'one from the revoked lease, one from the page');
    }, { ENABLE_CONTROL_BRIDGE: 'true', CONTROL_HELPER_PORT: String(helper.port) });
  } finally {
    await helper.stop();
  }
});

test('ControlBridge: callers share one connection attempt and events keep their order', async () => {
  const helper = await startFakeHelper();
  const bridge = new ControlBridge({ port: helper.port, logger: new Logger('error') });
  try {
    const attempts = [bridge.connect(), bridge.connect()];
    bridge.deliverInput({ type: 'mouse_move', x: 0.1, y: 0.1 });
    bridge.deliverInput({ type: 'mouse_move', x: 0.5, y: 0.5 });
    bridge.deliverInput({ type: 'mouse_down', button: 'left' });
    bridge.deliverInput({ type: 'mouse_up', button: 'left' });
    assert.deepEqual(await Promise.all(attempts), [true, true]);
    await helper.waitFor(3);
    assert.deepEqual(helper.received.map((event) => event.type), ['mouse_move', 'mouse_down', 'mouse_up']);
    assert.equal(helper.received[0].x, 0.5, 'only the newest position is worth keeping');
    assert.equal(helper.getConnectionCount(), 1);
  } finally {
    bridge.disconnect();
    await helper.stop();
  }
});

test('ControlBridge: events that could not be delivered are dropped and followed by a release', async () => {
  const gone = await startFakeHelper();
  await gone.stop();
  const bridge = new ControlBridge({ port: gone.port, logger: new Logger('error') });
  bridge.deliverInput({ type: 'key_down', code: 'ControlLeft' });
  assert.equal(await bridge.connect(), false);

  const helper = await startFakeHelper(gone.port);
  try {
    for (let index = 0; index < 200; index += 1) {
      bridge.deliverInput({ type: 'key_down', code: `Lost${index}` });
    }
    assert.ok(bridge.queuedEvents.length <= 64);
    assert.equal(await bridge.connect(), true);
    await helper.waitFor(2);
    assert.equal(helper.received[0].type, 'release_all');
    assert.equal(helper.received.at(-1).code, 'Lost199');
  } finally {
    bridge.disconnect();
    await helper.stop();
  }

  const closing = new ControlBridge({ port: gone.port, logger: new Logger('error') });
  const pending = closing.connect();
  closing.disconnect();
  assert.equal(await pending, false, 'nobody waits for ever for an attempt that was called off');
});

test('the port file of a helper that no longer runs is ignored', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lancam-port-'));
  const saved = { ProgramData: process.env.ProgramData, LOCALAPPDATA: process.env.LOCALAPPDATA };
  const writePortFile = (base, content) => {
    fs.mkdirSync(path.join(folder, base, 'LanCamera'), { recursive: true });
    fs.writeFileSync(path.join(folder, base, 'LanCamera', 'helper-port.json'), JSON.stringify(content));
  };
  try {
    process.env.ProgramData = path.join(folder, 'machine');
    process.env.LOCALAPPDATA = path.join(folder, 'user');
    assert.equal(resolveHelperPort(8765), 8765);

    const { pid: deadPid } = spawnSync(process.execPath, ['--version']);
    writePortFile('machine', { port: 9101, pid: deadPid });
    assert.equal(resolveHelperPort(8765), 8765);
    writePortFile('user', { port: 9102, pid: process.pid });
    assert.equal(resolveHelperPort(8765), 9102, 'the next file still counts');
    writePortFile('machine', { port: 9101 });
    assert.equal(resolveHelperPort(8765), 9101, 'a file without a process id cannot be checked');
    assert.equal(resolveHelperPort(9500), 9500, 'an explicitly configured port wins');
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
