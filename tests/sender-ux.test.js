/**
 * @file sender-ux.test.js
 * Runs the real sender page script under jsdom and checks what the person at the sending device sees and can do.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.resolve(__dirname, '../src/public/sender.html'), 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost:3000/sender?room=ux-room&pin=pin12345', pretendToBeVisual: true });
const { window } = dom;

class FakeTrack {
  constructor(kind) {
    this.kind = kind;
    this.label = `Fake ${kind}`;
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
  constructor(withAudio) {
    this.tracks = [new FakeTrack('video')];
    if (withAudio) {
      this.tracks.push(new FakeTrack('audio'));
    }
  }

  getTracks() {
    return this.tracks;
  }

  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === 'video');
  }

  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === 'audio');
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
    this.sent.push(typeof payload === 'function' ? { event, acknowledge: payload } : { event, payload, acknowledge });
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

  receive(event, data) {
    this.handlers.get(event)(data);
  }

  last(event) {
    return this.sent.filter((message) => message.event === event).pop();
  }
}

const fakeSocket = new FakeSocket();
const captureRequests = [];
const openedStreams = [];
let lanInfo = { lanUrl: 'http://192.168.1.20:3000' };
let holdLanInfo = null;

function installGlobal(name, value) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

Object.defineProperty(window, 'isSecureContext', { value: true });
Object.defineProperty(window.navigator, 'mediaDevices', {
  value: {
    getUserMedia: async (constraints) => {
      captureRequests.push(constraints);
      const stream = new FakeStream(Boolean(constraints.audio));
      openedStreams.push(stream);
      return stream;
    },
    enumerateDevices: async () => [
      { kind: 'videoinput', deviceId: 'cam-a', label: 'Camera A' },
      { kind: 'videoinput', deviceId: 'cam-b', label: 'Camera B' }
    ],
    addEventListener: () => {}
  }
});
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
installGlobal('fetch', async (url) => {
  if (url === '/api/lan-info') {
    await holdLanInfo;
    return { ok: true, json: async () => lanInfo };
  }
  return { ok: true, json: async () => ({ iceServers: [] }) };
});

await import('../src/public/js/sender.js');

const settle = async () => {
  for (let turn = 0; turn < 8; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};
const element = (id) => window.document.getElementById(id);
const change = (id, value) => {
  const field = element(id);
  if (typeof value === 'boolean') {
    field.checked = value;
  } else {
    field.value = value;
  }
  field.dispatchEvent(new window.Event('change'));
};

async function start() {
  element('btnStart').click();
  await settle();
}

async function startAndJoin() {
  await start();
  fakeSocket.last('room:join').acknowledge({ success: true, mediaMode: 'webrtc', hasPeer: false, senderToken: 'token-1', controlState: { enabled: false } });
  await settle();
}

afterEach(async () => {
  element('btnStop').click();
  await settle();
  window.innerWidth = 1024;
});

test.after(() => window.close());

test('without a network address the share card says that the link works only on this PC', async () => {
  lanInfo = { lanUrl: null };
  await startAndJoin();
  assert.match(element('viewerQrLinkInput').value, /^http:\/\/localhost:3000\/viewer\?/);
  assert.match(element('shareQrDesc').textContent, /only on this PC/);
  lanInfo = { lanUrl: 'http://192.168.1.20:3000' };
});

test('an address that arrives after Stop does not bring the share card back', async () => {
  let release;
  holdLanInfo = new Promise((resolve) => {
    release = resolve;
  });
  await startAndJoin();
  element('btnStop').click();
  release();
  holdLanInfo = null;
  await settle();
  assert.equal(element('shareQrCard').style.display, 'none');
});

test('the share card is a normal block and hands out an address other devices can open', async () => {
  await startAndJoin();
  assert.equal(element('shareQrCard').style.display, 'block', 'flex squeezed the card into one row');
  assert.equal(element('viewerQrLinkInput').value, 'http://192.168.1.20:3000/viewer?room=ux-room&pin=pin12345&autostart=1');
  change('chkIncludePinInLink', false);
  await settle();
  assert.equal(element('viewerQrLinkInput').value, 'http://192.168.1.20:3000/viewer?room=ux-room');
  change('chkIncludePinInLink', true);
});

test('links for a fallback room carry the transport mode', async () => {
  change('mediaMode', 'tunnel-relay');
  await startAndJoin();
  assert.equal(new URL(element('viewerQrLinkInput').value).searchParams.get('mode'), 'tunnel-relay');
  element('btnStop').click();
  change('mediaMode', 'webrtc');
});

test('in fallback mode the viewer count follows the room and one leaving viewer does not end Live', async () => {
  change('mediaMode', 'tunnel-relay');
  await startAndJoin();
  const viewers = [{ id: 'viewer-1', displayName: 'A' }, { id: 'viewer-2', displayName: 'B' }];
  fakeSocket.receive('room:participants', { senders: [], viewers });
  fakeSocket.receive('peer:joined', { peerId: 'viewer-2' });
  assert.equal(element('vitalViewers').textContent, '2 Viewers');
  fakeSocket.receive('room:participants', { senders: [], viewers: viewers.slice(0, 1) });
  fakeSocket.receive('peer:left', { peerId: 'viewer-2' });
  assert.equal(element('vitalViewers').textContent, '1 Viewer');
  assert.equal(element('statusText').textContent, 'Live (zrok Tunnel Relay)');
  fakeSocket.receive('room:participants', { senders: [], viewers: [] });
  fakeSocket.receive('peer:left', { peerId: 'viewer-1' });
  assert.equal(element('statusText').textContent, 'Waiting for viewers...');
  element('btnStop').click();
  change('mediaMode', 'webrtc');
});

test('Stop Streaming stays outside the collapsed part of the setup card', async () => {
  window.innerWidth = 390;
  await startAndJoin();
  const card = element('sessionSetupCard');
  assert.ok(card.classList.contains('setup-collapsed'));
  assert.notEqual(element('setupFormBody').style.display, 'none', 'hiding the whole form also hides Stop');
  assert.ok(element('btnStop').closest('#setupFormBody > .action-buttons-group'), 'the CSS keeps this group visible');
  assert.equal(element('btnToggleSetup').textContent, 'Settings');
  element('btnToggleSetup').click();
  assert.equal(card.classList.contains('setup-collapsed'), false);
  assert.equal(element('btnToggleSetup').textContent, 'Collapse');
  element('btnStop').click();
  assert.equal(card.classList.contains('setup-collapsed'), false);
});

test('Viewers, Share Stream and Developer Tools are cards of their own', () => {
  for (const id of ['viewersCard', 'shareQrCard', 'devToolsSection']) {
    assert.equal(element(id).closest('#sessionSetupCard'), null, id);
  }
});

test('Revoke always names the streamed room and reports what really happened', async () => {
  await startAndJoin();
  for (const id of ['roomId', 'accessPin', 'btnGenRoom', 'mediaMode']) {
    assert.equal(element(id).disabled, true, `${id} is locked while live`);
  }
  element('roomId').value = 'other-room';
  element('btnRevokeControl').click();
  const revoke = fakeSocket.last('control:revoke');
  assert.equal(revoke.payload.roomId, 'ux-room');
  revoke.acknowledge({ success: true, revoked: false });
  assert.equal(element('infoAlert').textContent, 'No viewer was in control.');
  revoke.acknowledge({ success: false, error: 'Unauthorized.' });
  assert.equal(element('errorAlert').textContent, 'Unauthorized.');
  element('btnStop').click();
  assert.equal(element('roomId').disabled, false);
  assert.equal(element('mediaMode').disabled, false);
  element('roomId').value = 'ux-room';
});

test('a new controller is announced and Revoke is made visible; Stop clears the control panel', async () => {
  window.innerWidth = 390;
  element('controlToggle').checked = true;
  await startAndJoin();
  fakeSocket.last('control:enable').acknowledge({ success: true, enabled: true, sessionPin: '373288' });
  assert.equal(element('controlPinDisplay').value, '373288');
  fakeSocket.receive('control:controller-joined', { controllerId: 'viewer-1', reconnected: false });
  assert.equal(element('sessionSetupCard').classList.contains('setup-collapsed'), false);
  assert.equal(element('advancedSettingsSection').open, true);
  assert.equal(element('btnRevokeControl').style.display, 'inline-block');
  assert.match(window.document.body.textContent, /A viewer now controls this PC/);

  element('btnToggleSetup').click();
  fakeSocket.receive('control:controller-joined', { controllerId: 'viewer-1', reconnected: true });
  assert.ok(element('sessionSetupCard').classList.contains('setup-collapsed'), 'a reconnect does not reopen the panel');

  element('btnStop').click();
  assert.equal(element('controlStatusBadge').textContent, 'Starts with the stream');
  assert.equal(element('controlPinDisplay').value, '------');
  assert.equal(element('btnRevokeControl').style.display, 'none');
  assert.equal(element('btnOpenPasswordModal').disabled, true);
  element('controlToggle').checked = false;
});

test('unticking the microphone ends the sound at once, ticking it opens the microphone again', async () => {
  element('audioToggle').checked = true;
  await startAndJoin();
  const [audioTrack] = openedStreams.at(-1).getAudioTracks();
  assert.equal(audioTrack.readyState, 'live');
  const requests = captureRequests.length;

  change('audioToggle', false);
  assert.equal(audioTrack.readyState, 'ended');
  assert.equal(openedStreams.at(-1).getVideoTracks()[0].readyState, 'live', 'the picture keeps running');
  assert.equal(captureRequests.length, requests);

  change('audioToggle', true);
  await settle();
  assert.equal(captureRequests.length, requests + 1);
  assert.equal(openedStreams.at(-1).getAudioTracks()[0].readyState, 'live');
  assert.equal(element('audioToggle').checked, true);
  change('audioToggle', false);
});

test('a first join that only succeeds on retry clears the error and shows the share card', async () => {
  await start();
  fakeSocket.last('room:join').acknowledge({ success: false, error: 'Too many failed attempts.' });
  assert.equal(element('errorAlert').textContent, 'Too many failed attempts.');
  window.dispatchEvent(new window.Event('online'));
  await settle();
  fakeSocket.last('room:join').acknowledge({ success: true, mediaMode: 'webrtc', hasPeer: false, senderToken: 'token-1', controlState: { enabled: false } });
  await settle();
  assert.equal(element('errorAlert').textContent, '');
  assert.equal(element('shareQrCard').style.display, 'block');
});

test('a viewer that leaves while Stop is pressed does not turn the status back to waiting', async () => {
  await startAndJoin();
  element('btnStop').click();
  fakeSocket.receive('peer:left', { peerId: 'viewer-1' });
  fakeSocket.receive('room:participants', { participants: [] });
  assert.equal(element('statusText').textContent, 'Stopped');
  assert.equal(element('viewersCard').style.display, 'none');
  assert.equal(element('videoOverlay').style.display, 'flex');
});

test('the chosen camera stays selected after Start, and Default or Flip Camera leaves it', async () => {
  element('cameraSelect').value = 'cam-b';
  await startAndJoin();
  assert.deepEqual(captureRequests.at(-1).video.deviceId, { exact: 'cam-b' });
  assert.equal(element('cameraSelect').value, 'cam-b');

  change('cameraSelect', '');
  await settle();
  assert.equal(captureRequests.at(-1).video.deviceId, undefined);

  change('cameraSelect', 'cam-b');
  await settle();
  element('btnHudFacing').click();
  await settle();
  assert.equal(captureRequests.at(-1).video.deviceId, undefined);
  assert.deepEqual(captureRequests.at(-1).video.facingMode, { ideal: 'user' });
  assert.equal(element('cameraSelect').value, '');
});

test('the header link asks before it ends a live stream', async () => {
  const link = window.document.querySelector('.header-link');
  let questions = 0;
  window.confirm = () => {
    questions += 1;
    return false;
  };
  const click = (init) => {
    const event = new window.MouseEvent('click', { cancelable: true, bubbles: true, ...init });
    link.dispatchEvent(event);
    return event.defaultPrevented;
  };
  link.href = '#'; // jsdom cannot load another page
  await startAndJoin();
  assert.equal(click(), true);
  assert.equal(questions, 1);
  click({ ctrlKey: true });
  assert.equal(questions, 1, 'a new tab does not end the stream');
  element('btnStop').click();
  click();
  assert.equal(questions, 1, 'nothing to lose when stopped');
});

test('Gen creates a new room ID each time', () => {
  element('btnGenRoom').click();
  const first = element('roomId').value;
  element('btnGenRoom').click();
  assert.match(first, /^[a-z0-9]{6}$/);
  assert.notEqual(element('roomId').value, first);
});
