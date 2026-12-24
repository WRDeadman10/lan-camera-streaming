/**
 * @file room-lifecycle.test.js
 * Who is in a room, who owns it and who may control it after somebody leaves, drops out or reconnects.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { io as Client } from 'socket.io-client';
import { loadConfig } from '../src/server/config.js';
import { Logger } from '../src/server/logger.js';
import { createServer } from '../src/server/server.js';
import { setupSignaling } from '../src/server/signaling.js';

const AccessPin = 'lifecycle123';

async function withApp(run) {
  const config = loadConfig({ PORT: '3061', ACCESS_PIN: AccessPin, ENABLE_MDNS: 'false', ENABLE_RTSP: 'false', ENABLE_VCAM_SHM_BRIDGE: 'false', TRUST_PROXY: 'true' });
  config.controlAuthFilePath = path.join(os.tmpdir(), `test-lifecycle-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const logger = new Logger('error');
  const { httpServer } = createServer(config, logger);
  const signaling = setupSignaling(httpServer, config, logger);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
  const clients = [];
  const connect = (options = {}) => new Promise((resolve) => {
    const client = Client(baseUrl, { forceNew: true, transports: ['websocket'], ...options });
    clients.push(client);
    client.on('connect', () => resolve(client));
  });
  try {
    await run({ signaling, connect });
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

test('a client that vanishes without a goodbye is dropped within 25 seconds', async () => {
  await withApp(async ({ signaling }) => {
    const { pingInterval, pingTimeout } = signaling.io.engine.opts;
    assert.ok(pingInterval + pingTimeout <= 25000, `ghost lifetime ${pingInterval + pingTimeout} ms`);
    assert.ok(pingTimeout >= 10000, 'a slow uplink must not look like a dead connection');
  });
});

test('a sender that left cannot throw out the sender that replaced it', async () => {
  await withApp(async ({ signaling, connect }) => {
    const [first, second, viewer] = await Promise.all([connect(), connect(), connect()]);
    const firstJoin = await join(first, 'owner-room', 'sender');
    await join(viewer, 'owner-room', 'viewer');
    const left = nextEvent(viewer, 'peer:left');
    first.close();
    await left;

    const secondJoin = await join(second, 'owner-room', 'sender');
    assert.equal(secondJoin.success, true);
    assert.notEqual(secondJoin.senderToken, firstJoin.senderToken, 'the room has a new owner');

    const returning = await connect();
    const refused = await join(returning, 'owner-room', 'sender', { reconnect: true, senderToken: firstJoin.senderToken });
    assert.equal(refused.success, false);
    assert.equal(refused.code, 'SENDER_BUSY');
    assert.equal(signaling.roomManager.getRoom('owner-room').senderSocketId, second.id);
  });
});

test('refusals that a retry cannot fix carry a code', async () => {
  await withApp(async ({ connect }) => {
    const client = await connect();
    assert.equal((await join(client, 'code-room', 'sender', { pin: 'wrong' })).code, 'INVALID_PIN');
    assert.equal((await join(client, 'x', 'sender')).code, 'INVALID_ROOM_ID');
    const viewer = await connect();
    await join(viewer, 'code-room', 'viewer', { mediaMode: 'webrtc' });
    assert.equal((await join(client, 'code-room', 'sender', { mediaMode: 'tunnel-relay' })).code, 'MODE_MISMATCH');
  });
});

test('room ids are trimmed and role aliases are announced under their normal name', async () => {
  await withApp(async ({ connect }) => {
    const [sender, receiver] = await Promise.all([connect(), connect()]);
    await join(sender, 'trim-room', 'sender');
    const joined = nextEvent(sender, 'peer:joined');
    const answer = await join(receiver, ' trim-room ', 'webrtc-receiver');
    assert.equal(answer.hasPeer, true, 'same room as the sender');
    assert.equal((await joined).role, 'viewer');
  });
});

test('the shared access PIN does not let a stranger switch remote control on or off for a live sender', async () => {
  await withApp(async ({ signaling, connect }) => {
    const [sender, stranger] = await Promise.all([connect(), connect()]);
    await join(sender, 'host-room', 'sender');
    const on = await emitAck(stranger, 'control:enable', { roomId: 'host-room', pin: AccessPin, enabled: true });
    assert.equal(on.success, false);
    assert.equal(signaling.remoteControlManager.isControlEnabled('host-room'), false);

    await emitAck(sender, 'control:enable', { roomId: 'host-room', enabled: true });
    const off = await emitAck(stranger, 'control:enable', { roomId: 'host-room', pin: AccessPin, enabled: false });
    assert.equal(off.success, false);
    assert.equal(signaling.remoteControlManager.isControlEnabled('host-room'), true);

    const early = await emitAck(stranger, 'control:enable', { roomId: 'not-started-yet', pin: AccessPin, enabled: true });
    assert.equal(early.success, true, 'switching it on before the room has a sender still works');
  });
});

test('a controller that lost its connection resumes with its token, and an expired lease is announced', async () => {
  await withApp(async ({ signaling, connect }) => {
    const [sender, viewer] = await Promise.all([connect(), connect()]);
    await join(sender, 'lease-room', 'sender');
    await join(viewer, 'lease-room', 'viewer');
    const enabled = await emitAck(sender, 'control:enable', { roomId: 'lease-room', enabled: true });
    const lease = await emitAck(viewer, 'control:request-lease', { roomId: 'lease-room', credential: enabled.sessionPin });
    assert.equal(lease.success, true);

    let dropped = nextEvent(sender, 'control:controller-disconnected');
    viewer.close();
    await dropped;
    const returned = await connect();
    await join(returned, 'lease-room', 'viewer');
    const resumed = await emitAck(returned, 'control:request-lease', { roomId: 'lease-room', credential: '', controllerToken: lease.controllerToken });
    assert.equal(resumed.success, true);
    assert.equal(resumed.reconnected, true);

    signaling.remoteControlManager.gracePeriodMs = 50;
    dropped = nextEvent(sender, 'control:controller-disconnected');
    returned.close();
    await dropped;
    const state = await nextEvent(sender, 'control:state');
    assert.equal(state.hasController, false, 'the host page must not show "Reconnecting" for ever');
  });
});

test('asking to resume without a lease is not counted as a wrong PIN', async () => {
  await withApp(async ({ connect }) => {
    const [sender, viewer] = await Promise.all([connect(), connect()]);
    await join(sender, 'resume-room', 'sender');
    await join(viewer, 'resume-room', 'viewer');
    const enabled = await emitAck(sender, 'control:enable', { roomId: 'resume-room', enabled: true });
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const refused = await emitAck(viewer, 'control:request-lease', { roomId: 'resume-room', credential: '', controllerToken: 'expired' });
      assert.equal(refused.success, false);
    }
    assert.equal((await emitAck(viewer, 'control:request-lease', { roomId: 'resume-room', credential: enabled.sessionPin })).success, true);
  });
});

test('behind a proxy, one visitor guessing control PINs does not lock out the others', async () => {
  await withApp(async ({ connect }) => {
    const sender = await connect();
    const guesser = await connect({ extraHeaders: { 'x-forwarded-for': '198.51.100.1' } });
    const viewer = await connect({ extraHeaders: { 'x-forwarded-for': '198.51.100.2' } });
    await join(sender, 'proxy-room', 'sender');
    await join(guesser, 'proxy-room', 'viewer');
    await join(viewer, 'proxy-room', 'viewer');
    const enabled = await emitAck(sender, 'control:enable', { roomId: 'proxy-room', enabled: true });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await emitAck(guesser, 'control:request-lease', { roomId: 'proxy-room', credential: 'nope' });
    }
    const blocked = await emitAck(guesser, 'control:request-lease', { roomId: 'proxy-room', credential: enabled.sessionPin });
    assert.equal(blocked.success, false, 'the guesser is locked out');
    assert.equal((await emitAck(viewer, 'control:request-lease', { roomId: 'proxy-room', credential: enabled.sessionPin })).success, true);
  });
});

test('studio: only the active camera offers, an inactive one leaves without side effects, and a successor takes over', async () => {
  await withApp(async ({ signaling, connect }) => {
    const [camera1, camera2, viewer] = await Promise.all([connect(), connect(), connect()]);
    await join(camera1, 'studio-life', 'studio-sender');
    await join(camera2, 'studio-life', 'studio-sender');
    await join(viewer, 'studio-life', 'viewer');
    await emitAck(camera1, 'control:enable', { roomId: 'studio-life', enabled: true });

    const offers = [];
    viewer.on('webrtc:offer', (data) => offers.push(data.senderId));
    camera2.emit('webrtc:offer', { sdp: 'inactive', type: 'offer', targetId: viewer.id });
    await emitAck(camera2, 'chat:history', {}); // the server has handled everything camera2 sent before
    const offered = nextEvent(viewer, 'webrtc:offer');
    camera1.emit('webrtc:offer', { sdp: 'active', type: 'offer', targetId: viewer.id });
    await offered;
    assert.deepEqual(offers, [camera1.id]);

    let left = nextEvent(viewer, 'peer:left');
    camera2.close();
    await left;
    assert.equal(signaling.remoteControlManager.isControlEnabled('studio-life'), true, 'the controlled PC is still there');

    const camera3 = await connect();
    await join(camera3, 'studio-life', 'studio-sender');
    const takeOver = nextEvent(camera3, 'studio:activate');
    const switched = nextEvent(viewer, 'studio:switched');
    left = nextEvent(viewer, 'peer:left');
    camera1.close();
    await left;
    assert.equal((await takeOver).viewerId, viewer.id);
    assert.equal((await switched).activeCameraId, camera3.id);
    assert.equal(signaling.remoteControlManager.isControlEnabled('studio-life'), false, 'the new PC has not agreed to remote control');
  });
});
