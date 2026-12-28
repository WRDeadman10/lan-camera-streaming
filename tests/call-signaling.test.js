import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as Client } from 'socket.io-client';
import { loadConfig } from '../src/server/config.js';
import { Logger } from '../src/server/logger.js';
import { createServer } from '../src/server/server.js';
import { setupSignaling } from '../src/server/signaling.js';
import { CallLinks, resolveCallLinkSecretPath } from '../src/server/call-links.js';

const Pin = 'testpass';
const OwnCamera = { hasCamera: true, isMicOn: true, canFlip: true, facing: 'user' };

async function withServer(run, settings = {}) {
  const config = { ...loadConfig({ ACCESS_PIN: Pin, ENABLE_MDNS: 'false', ENABLE_RTSP: 'false', ENABLE_VCAM_SHM_BRIDGE: 'false' }), ...settings };
  const logger = new Logger('error');
  const { httpServer } = createServer(config, logger);
  const { io } = setupSignaling(httpServer, config, logger);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${httpServer.address().port}`;
  const clients = [];

  async function connect() {
    const socket = Client(`${url}/call`, { forceNew: true });
    clients.push(socket);
    const received = [];
    socket.onAny((eventName, payload) => received.push({ eventName, payload }));
    await new Promise((resolve) => socket.once('connect', resolve));
    return {
      socket,
      received,
      send: (eventName, payload) => socket.timeout(3000).emitWithAck(eventName, payload),
      join: (payload = {}) => socket.timeout(3000).emitWithAck('call:join', { callId: 'family', pin: Pin, name: 'Asha', media: OwnCamera, ...payload }),
      next: async (eventName, matches = () => true) => {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const index = received.findIndex((entry) => entry.eventName === eventName && matches(entry.payload));
          if (index !== -1) {
            return received.splice(index, 1)[0].payload;
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`No ${eventName} arrived`);
      }
    };
  }

  try {
    await run({ connect, url });
  } finally {
    clients.forEach((socket) => socket.disconnect());
    io.close();
    httpServer.closeAllConnections();
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

/** Two people in one call: "asha" was first, "ravi" joined with the link. */
async function withCall(run, settings) {
  await withServer(async ({ connect }) => {
    const asha = await connect();
    const first = await asha.join();
    const ravi = await connect();
    const second = await ravi.join({ pin: undefined, key: first.key, name: 'Ravi' });
    assert.equal(second.success, true);
    await run({ asha, ravi, ashaId: first.selfId, raviId: second.selfId, connect, key: first.key });
  }, settings);
}

test('a call opens with the PIN or with the key of its link, and with nothing else', async () => {
  await withServer(async ({ connect }) => {
    const person = await connect();
    assert.equal((await person.join({ pin: undefined })).code, 'PIN_REQUIRED');
    assert.equal((await person.join({ pin: 'wrong' })).code, 'INVALID_PIN');
    assert.equal((await person.join({ callId: '../x' })).code, 'INVALID_CALL');
    const { success, key } = await person.join();
    assert.equal(success, true);
    const guest = await connect();
    assert.equal((await guest.join({ pin: undefined, key, callId: 'other-call' })).code, 'PIN_REQUIRED');
    assert.equal((await guest.join({ pin: undefined, key })).success, true);
  });
});

test('guessing the PIN locks the address out, but a link still works', async () => {
  await withServer(async ({ connect }) => {
    const host = await connect();
    const { key } = await host.join();
    const guesser = await connect();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await guesser.join({ pin: `wrong-${attempt}` });
    }
    assert.equal((await guesser.join()).code, 'LOCKED_OUT');
    assert.equal((await guesser.join({ pin: undefined, key })).success, true);
  });
});

test('the newcomer learns who is there, the others learn about the newcomer', async () => {
  await withCall(async ({ asha, ravi, ashaId, raviId }) => {
    const joined = await asha.next('call:joined');
    assert.deepEqual(joined, { id: raviId, name: 'Ravi', media: OwnCamera });
    ravi.socket.disconnect();
    assert.deepEqual(await asha.next('call:left'), { id: raviId });
    assert.notEqual(ashaId, raviId);
  });
});

test('a call takes four people, and a reconnecting page takes its own place', async () => {
  await withServer(async ({ connect }) => {
    const clientId = 'a'.repeat(24);
    const people = [];
    for (let index = 0; index < 4; index += 1) {
      const person = await connect();
      assert.equal((await person.join(index === 3 ? { clientId } : {})).success, true);
      people.push(person);
    }
    const fifth = await connect();
    assert.equal((await fifth.join()).code, 'CALL_FULL');
    const again = await connect();
    const answer = await again.join({ clientId });
    assert.equal(answer.success, true);
    assert.equal(answer.participants.length, 3);
  });
});

test('WebRTC messages reach only people of the same call', async () => {
  await withCall(async ({ asha, ravi, ashaId, raviId, connect }) => {
    const description = { type: 'offer', sdp: 'v=0' };
    assert.equal((await ravi.send('call:signal', { targetId: ashaId, attempt: 1, description })).success, true);
    assert.deepEqual(await asha.next('call:signal'), { fromId: raviId, attempt: 1, description });
    const candidate = { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 };
    await asha.send('call:signal', { targetId: raviId, attempt: 1, candidate });
    assert.deepEqual((await ravi.next('call:signal')).candidate, candidate);

    const stranger = await connect();
    await stranger.join({ callId: 'other-call' });
    assert.equal((await stranger.send('call:signal', { targetId: ashaId, attempt: 1, description })).success, false);
    assert.equal((await stranger.send('call:ask', { targetId: ashaId, kind: 'flip-camera' })).success, false);
    assert.equal((await ravi.send('call:signal', { targetId: ashaId, attempt: 1, description: { type: 'offer', sdp: 'x'.repeat(200001) } })).success, false);
    assert.equal(asha.received.some(({ eventName }) => eventName === 'call:signal' || eventName === 'call:request'), false);
  });
});

test('turning the camera of somebody else: ask, OK, done', async () => {
  await withCall(async ({ asha, ravi, ashaId, raviId }) => {
    const { requestId } = await ravi.send('call:ask', { targetId: ashaId, kind: 'flip-camera' });
    const question = await asha.next('call:request');
    assert.equal(question.requestId, requestId);
    assert.equal(question.fromName, 'Ravi');
    assert.equal((await ravi.send('call:ask', { targetId: ashaId, kind: 'flip-camera' })).code, 'BUSY');

    assert.equal((await ravi.send('call:answer', { requestId, isAccepted: true })).success, false, 'the asking person cannot answer');
    assert.equal((await asha.send('call:answer-done', { requestId, isDone: true })).success, false, 'not before the OK');
    assert.equal((await asha.send('call:answer', { requestId, isAccepted: true })).success, true);
    assert.equal((await ravi.next('call:request-result')).status, 'accepted');
    await asha.send('call:media', { ...OwnCamera, facing: 'environment' });
    await asha.send('call:answer-done', { requestId, isDone: true });
    assert.deepEqual(await ravi.next('call:request-result'), { requestId, kind: 'flip-camera', targetId: ashaId, status: 'done' });
    assert.deepEqual(await ravi.next('call:media'), { id: ashaId, media: { ...OwnCamera, facing: 'environment' } });
    assert.equal((await asha.send('call:ask', { targetId: raviId, kind: 'flip-camera' })).success, true);
  });
});

test('Cancel refuses, and the same person cannot ask again at once', async () => {
  await withCall(async ({ asha, ravi, ashaId }) => {
    const { requestId } = await ravi.send('call:ask', { targetId: ashaId, kind: 'flip-camera' });
    await asha.send('call:answer', { requestId, isAccepted: false });
    assert.equal((await ravi.next('call:request-result')).status, 'declined');
    assert.equal((await asha.send('call:answer', { requestId, isAccepted: true })).code, 'EXPIRED');
    assert.equal((await ravi.send('call:ask', { targetId: ashaId, kind: 'flip-camera' })).code, 'TOO_SOON');
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal((await ravi.send('call:ask', { targetId: ashaId, kind: 'flip-camera' })).success, true);
  }, { callRequestCooldownMs: 60 });
});

test('a question without an answer closes by itself and does nothing', async () => {
  await withCall(async ({ asha, ravi, ashaId }) => {
    const { requestId } = await ravi.send('call:ask', { targetId: ashaId, kind: 'flip-camera' });
    assert.equal((await ravi.next('call:request-result')).status, 'expired');
    assert.deepEqual(await asha.next('call:request-closed'), { requestId });
    assert.equal((await asha.send('call:answer', { requestId, isAccepted: true })).code, 'EXPIRED');
  }, { callRequestLifetimeMs: 50 });
});

test('a question closes when the asking person leaves or cancels', async () => {
  await withCall(async ({ asha, ravi, ashaId }) => {
    const first = await ravi.send('call:ask', { targetId: ashaId, kind: 'flip-camera' });
    assert.equal((await ravi.send('call:ask-cancel', { requestId: first.requestId })).success, true);
    assert.equal((await asha.next('call:request-closed')).requestId, first.requestId);
    const second = await ravi.send('call:ask', { targetId: ashaId, kind: 'flip-camera' });
    ravi.socket.disconnect();
    await asha.next('call:request-closed', ({ requestId }) => requestId === second.requestId);
  });
});

test('only questions that make sense are asked', async () => {
  await withCall(async ({ asha, ravi, ashaId, raviId }) => {
    assert.equal((await ravi.send('call:ask', { targetId: ashaId, kind: 'unmute' })).code, 'ALREADY_ON');
    assert.equal((await ravi.send('call:ask', { targetId: ashaId, kind: 'format-phone' })).success, false);
    assert.equal((await ravi.send('call:ask', { targetId: raviId, kind: 'flip-camera' })).success, false, 'not oneself');
    await asha.send('call:media', { ...OwnCamera, canFlip: false, isMicOn: false });
    assert.equal((await ravi.send('call:ask', { targetId: ashaId, kind: 'flip-camera' })).code, 'NO_SECOND_CAMERA');
    assert.equal((await ravi.send('call:ask', { targetId: ashaId, kind: 'unmute' })).success, true);
  });
});

test('the page is served at /call', async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/call`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /<title>Video Call<\/title>/);
  });
});

test('links stay valid after a restart as long as the secret file exists', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'call-links-'));
  try {
    const secretPath = path.join(folder, 'sub', 'secret');
    const key = new CallLinks({ secretPath }).createKey('family');
    assert.equal(new CallLinks({ secretPath }).isValidKey('family', key), true);
    assert.equal(new CallLinks({ secretPath }).isValidKey('family2', key), false);
    assert.equal(new CallLinks().isValidKey('family', key), false);
    for (const wrong of [undefined, '', 'x', { length: 22 }]) {
      assert.equal(new CallLinks({ secretPath }).isValidKey('family', wrong), false);
    }
  } finally {
    fs.rmSync(folder, { recursive: true });
  }
  assert.equal(resolveCallLinkSecretPath({ CALL_LINK_SECRET_FILE: '/x/y' }), '/x/y');
});
