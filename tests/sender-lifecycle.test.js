/**
 * @file sender-lifecycle.test.js
 * Runs the real sender page script under jsdom: a page that says "stopped" must never be a sender in the room.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.resolve(__dirname, '../src/public/sender.html'), 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost:3000/sender?room=life-room&pin=pin12345', pretendToBeVisual: true });
const { window } = dom;

class FakeTrack {
  constructor() {
    this.kind = 'video';
    this.label = 'Fake camera';
    this.readyState = 'live';
  }

  stop() {
    this.readyState = 'ended';
  }

  getSettings() {
    return { width: 640, height: 480, frameRate: 30 };
  }

  getCapabilities() {
    return {};
  }

  addEventListener() {}
}

class FakeStream {
  constructor() {
    this.track = new FakeTrack();
  }

  getTracks() {
    return [this.track];
  }

  getVideoTracks() {
    return [this.track];
  }

  getAudioTracks() {
    return [];
  }
}

class FakeSocket {
  constructor() {
    this.id = 'page-socket';
    this.connected = true;
    this.handlers = new Map();
    this.sent = [];
    this.volatile = { emit: () => {} };
  }

  on(event, handler) {
    this.handlers.set(event, handler);
    return this;
  }

  once(event, handler) {
    return this.on(event, handler);
  }

  off() {
    return this;
  }

  emit(event, payload, acknowledge) {
    this.sent.push({ event, payload, acknowledge });
    return this;
  }

  timeout() {
    return { emit: (event, payload, acknowledge) => this.emit(event, payload, (response) => acknowledge(null, response)) };
  }

  connect() {
    this.connected = true;
  }

  disconnect() {
    this.connected = false;
  }

  sentCount(event) {
    return this.sent.filter((message) => message.event === event).length;
  }

  last(event) {
    return this.sent.filter((message) => message.event === event).pop();
  }

  // The server's view: is this page a sender after everything it has sent so far?
  isSenderInRoom() {
    const membership = this.sent.filter((message) => message.event === 'room:join' || message.event === 'room:leave').pop();
    return Boolean(membership && membership.event === 'room:join');
  }
}

const fakeSocket = new FakeSocket();
const pendingCaptures = [];
const openedStreams = [];
const beacons = [];

function installGlobal(name, value) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

Object.defineProperty(window, 'isSecureContext', { value: true });
Object.defineProperty(window.navigator, 'mediaDevices', {
  value: {
    getUserMedia: () => new Promise((resolve) => pendingCaptures.push(() => {
      const stream = new FakeStream();
      openedStreams.push(stream);
      resolve(stream);
    })),
    enumerateDevices: async () => [],
    addEventListener: () => {}
  }
});
window.navigator.sendBeacon = (url, body) => beacons.push({ url, body });
window.HTMLMediaElement.prototype.play = async () => {};
window.HTMLMediaElement.prototype.pause = () => {};
window.HTMLMediaElement.prototype.load = () => {};
Object.defineProperty(window.HTMLMediaElement.prototype, 'srcObject', { value: null, writable: true });
window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage: () => {} });
installGlobal('window', window);
installGlobal('document', window.document);
installGlobal('navigator', window.navigator);
installGlobal('localStorage', window.localStorage);
installGlobal('sessionStorage', window.sessionStorage);
installGlobal('io', () => fakeSocket);
installGlobal('fetch', async () => ({ ok: true, json: async () => ({ iceServers: [] }) }));

await import('../src/public/js/sender.js');

const settle = async () => {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};
const element = (id) => window.document.getElementById(id);
const leavePage = () => window.dispatchEvent(new window.Event('pagehide'));

async function start() {
  element('btnStart').click();
  await settle();
}

async function openCamera() {
  pendingCaptures.shift()();
  await settle();
}

async function startAndJoin() {
  fakeSocket.connected = true;
  await start();
  await openCamera();
  fakeSocket.last('room:join').acknowledge({ success: true, mediaMode: 'webrtc', hasPeer: false, senderToken: 'token-1', controlState: { enabled: false } });
  await settle();
}

test('leaving while the camera is still opening releases the camera and never joins the room', async () => {
  const joinsBefore = fakeSocket.sentCount('room:join');
  await start();
  leavePage();
  await openCamera();
  assert.equal(fakeSocket.sentCount('room:join'), joinsBefore, 'the cancelled start must not become a sender');
  assert.equal(openedStreams.at(-1).track.readyState, 'ended', 'the camera is switched off');
  assert.equal(element('btnStart').textContent, 'Cast the Vision');
  assert.equal(element('btnStart').disabled, false);
});

test('an answer that arrives after Stop does not bring the session back', async () => {
  fakeSocket.connected = true;
  await start();
  await openCamera();
  const join = fakeSocket.last('room:join');
  element('btnStop').click();
  join.acknowledge({ success: true, mediaMode: 'webrtc', hasPeer: false, senderToken: 'token-1' });
  await settle();
  assert.equal(fakeSocket.isSenderInRoom(), false);
  assert.equal(element('statusText').textContent, 'Vision ended');
});

test('a download or app link (beforeunload without leaving) keeps the stream running, really leaving ends it', async () => {
  await startAndJoin();
  window.dispatchEvent(new window.Event('beforeunload'));
  assert.equal(fakeSocket.isSenderInRoom(), true);
  assert.equal(openedStreams.at(-1).track.readyState, 'live');

  leavePage();
  assert.equal(fakeSocket.isSenderInRoom(), false);
  assert.equal(fakeSocket.connected, false, 'a page in the back/forward cache must not keep its connection');
  assert.equal(openedStreams.at(-1).track.readyState, 'ended');
});

test('Stop while the camera is being re-opened for a rejoin does not leave a sender behind', async () => {
  await startAndJoin();
  openedStreams.at(-1).track.readyState = 'ended'; // the phone took the camera away in the background
  fakeSocket.handlers.get('connect')(); // connection is back: the page re-opens the camera, then rejoins
  await settle();
  assert.equal(pendingCaptures.length, 1, 'the camera is being re-opened');
  element('btnStop').click();
  await openCamera();
  assert.equal(fakeSocket.isSenderInRoom(), false);
  assert.equal(openedStreams.at(-1).track.readyState, 'ended');
});

test('a reload of the same tab may take its own room back; a wrong PIN is not retried', async () => {
  await start();
  await openCamera();
  const join = fakeSocket.last('room:join');
  assert.equal(join.payload.reconnect, true);
  assert.equal(join.payload.senderToken, 'token-1');
  const joins = fakeSocket.sentCount('room:join');
  join.acknowledge({ success: false, error: 'Invalid access PIN', code: 'INVALID_PIN' });
  await settle();
  assert.equal(fakeSocket.sentCount('room:join'), joins);
  assert.equal(element('btnStart').disabled, false);
  assert.equal(element('statusText').textContent, 'Vision ended');
});

test('a sender thrown out by the super admin stops, says why and does not come back by itself', async () => {
  await startAndJoin();
  const joins = fakeSocket.sentCount('room:join');
  fakeSocket.handlers.get('room:expelled')({ reason: 'room-closed', roomId: 'life-room' });
  await settle();
  assert.equal(element('statusText').textContent, 'Chamber destroyed');
  assert.match(element('errorAlert').textContent, /destroyed this chamber/);
  assert.equal(element('btnStart').disabled, false);
  assert.equal(fakeSocket.sentCount('room:join'), joins);
  await startAndJoin();
  assert.equal(fakeSocket.isSenderInRoom(), true, 'starting again by hand works');
});

test('leaving over HTTP long-polling says goodbye with a beacon, a WebSocket needs none', () => {
  fakeSocket.connected = true;
  fakeSocket.io = { engine: { id: 'abc 1', transport: { name: 'polling' } } };
  leavePage();
  assert.deepEqual(beacons, [{ url: '/socket.io/?EIO=4&transport=polling&sid=abc%201', body: '1' }]);
  fakeSocket.io = { engine: { id: 'abc 1', transport: { name: 'websocket' } } };
  leavePage();
  assert.equal(beacons.length, 1);
  window.close();
});
