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

/** The native helper of this PC as the page sees it: /health, POST requests and the WebSocket. */
class FakeHelper {
  constructor() {
    this.health = { status: 'ok', running: true, authorized: true, heldKeys: 0 };
    this.posts = [];
    this.frames = [];
    this.replies = {}; // path -> { status, body }
    this.isWebSocketAllowed = true;
    this.webSocket = null;
    this.healthChecks = 0;
  }

  answer(url, init = {}) {
    const { port, pathname } = new URL(url);
    if (port !== '8765') {
      throw new TypeError('Failed to fetch');
    }
    if (pathname === '/health') {
      this.healthChecks += 1;
      return { ok: true, status: 200, json: async () => ({ ...this.health }) };
    }
    this.posts.push({ path: pathname, body: init.body ? JSON.parse(init.body) : null });
    const { status = 200, body = { success: true } } = this.replies[pathname] || {};
    return { ok: status < 400, status, json: async () => body };
  }

  /** Every message for the helper, whichever way it came. */
  inputs() {
    const posted = this.posts.filter((post) => post.path === '/input').map((post) => post.body);
    return [...this.frames, ...posted].filter((message) => message.type !== 'clipboard_subscribe');
  }

  stop() {
    helper = null;
    if (this.webSocket) {
      this.webSocket.readyState = 3;
      this.webSocket.onclose();
    }
  }
}

class FakeWebSocket {
  static CONNECTING = 0;

  static OPEN = 1;

  constructor() {
    this.readyState = FakeWebSocket.CONNECTING;
    const owner = helper;
    setImmediate(() => {
      if (!owner || !owner.isWebSocketAllowed) {
        this.readyState = 3;
        this.onclose();
        return;
      }
      this.owner = owner;
      owner.webSocket = this;
      this.readyState = FakeWebSocket.OPEN;
      this.onopen();
    });
  }

  send(text) {
    this.owner.frames.push(JSON.parse(text));
  }
}

let helper = null;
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
installGlobal('WebSocket', FakeWebSocket);
installGlobal('fetch', async (url, init) => {
  if (String(url).startsWith('http://127.0.0.1:')) {
    if (!helper) {
      throw new TypeError('Failed to fetch');
    }
    return helper.answer(url, init);
  }
  if (url === '/api/component-releases') {
    return { ok: true, json: async () => ({ helper: '1.0.60', driver: null }) };
  }
  if (url === '/api/lan-info') {
    await holdLanInfo;
    return { ok: true, json: async () => lanInfo };
  }
  return { ok: true, json: async () => ({ iceServers: [] }) };
});

window.fetch = globalThis.fetch;
// The page's own timers (retries, messages) would keep this process alive after the last test.
const sleep = ((start) => (ms) => new Promise((resolve) => start(resolve, ms)))(globalThis.setTimeout);
for (const name of ['setInterval', 'setTimeout']) {
  const start = globalThis[name];
  installGlobal(name, (...args) => start(...args).unref());
}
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

/** Live, with a running helper and a viewer in control. */
async function startControlled({ useWebSocket = true } = {}) {
  helper = new FakeHelper();
  helper.isWebSocketAllowed = useWebSocket;
  element('controlToggle').checked = true;
  await startAndJoin();
  fakeSocket.last('control:enable').acknowledge({ success: true, enabled: true, sessionPin: '373288' });
  fakeSocket.receive('control:controller-joined', { controllerId: 'viewer-1', reconnected: false });
  await helperFound();
  helper.frames = [];
  helper.posts = [];
  fakeSocket.sent = [];
  return helper;
}

// The page may still be in the pause between two of its searches.
const helperFound = async () => {
  await waitUntil(() => element('controlHelperRunningIndicator').style.display === 'inline-flex');
  await settle();
};

const isNoticeShown = (id) => element(id).classList.contains('visible');
const waitUntil = async (predicate) => {
  while (!predicate()) {
    await sleep(20);
  }
};
const remoteInput = (event, controllerId = 'viewer-1') => fakeSocket.receive('control:input', { event, controllerId, injected: false });

afterEach(async () => {
  element('btnStop').click();
  if (helper) {
    helper.stop();
  }
  element('controlToggle').checked = false;
  element('controlToggle').dispatchEvent(new window.Event('change'));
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
  assert.equal(element('vitalViewers').textContent, '2 Seers');
  fakeSocket.receive('room:participants', { senders: [], viewers: viewers.slice(0, 1) });
  fakeSocket.receive('peer:left', { peerId: 'viewer-2' });
  assert.equal(element('vitalViewers').textContent, '1 Seer');
  assert.equal(element('statusText').textContent, 'Vision Live (zrok Tunnel Relay)');
  fakeSocket.receive('room:participants', { senders: [], viewers: [] });
  fakeSocket.receive('peer:left', { peerId: 'viewer-1' });
  assert.equal(element('statusText').textContent, 'Waiting for Seers...');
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
  assert.equal(element('infoAlert').textContent, 'No Seer was in control.');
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
  assert.match(window.document.body.textContent, /A Seer now controls this PC/);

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
  assert.equal(element('statusText').textContent, 'Vision ended');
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
  element('roomId').value = 'ux-room';
});

test('while no helper was ever found nothing is sent to it when the stream stops', async () => {
  const requests = [];
  helper = { answer: (url) => { requests.push(new URL(url).pathname); throw new TypeError('Failed to fetch'); }, stop: () => { helper = null; } };
  await startAndJoin();
  element('btnStop').click();
  await settle();
  assert.deepEqual(requests, []);
});

for (const useWebSocket of [true, false]) {
  test(`keys held by the viewer are lifted when control ends in any way (${useWebSocket ? 'WebSocket' : 'HTTP'})`, async () => {
    const endings = {
      'switched off here': () => change('controlToggle', false),
      'switched off by the server': () => fakeSocket.receive('control:state', { enabled: false, hasController: false, controllerId: null }),
      'the controller left': () => fakeSocket.receive('control:controller-left', { controllerId: 'viewer-1', reason: 'released' }),
      'the stream was stopped': () => element('btnStop').click(),
      'the page lost the server': () => fakeSocket.receive('disconnect', 'transport close')
    };
    for (const [name, end] of Object.entries(endings)) {
      const running = await startControlled({ useWebSocket });
      remoteInput({ type: 'key_down', code: 'ShiftLeft' });
      end();
      await settle();
      const inputs = running.inputs();
      assert.deepEqual(inputs[0], { type: 'key_down', code: 'ShiftLeft' }, name);
      assert.equal(inputs[1] && inputs[1].type, 'release_all', name);
      element('btnStop').click();
      remoteInput({ type: 'key_down', code: 'KeyA' });
      await settle();
      assert.equal(running.inputs().some((input) => input.code === 'KeyA'), false, name);
      running.stop();
      change('controlToggle', false);
      await settle();
    }
  });
}

test('an outdated helper is offered the new version, a current one is not', async () => {
  const isOffered = () => element('controlHelperUpdate').style.display === 'flex';
  await startControlled();
  assert.equal(isOffered(), true, 'an old helper does not report its version');
  assert.match(element('controlHelperUpdateText').textContent, /1\.0\.60 is available/);
  assert.match(element('controlHelperUpdate').querySelector('a').href, /\/download\/control-helper-setup$/);

  change('controlToggle', false);
  assert.equal(isOffered(), false);

  helper.health.version = '1.0.59';
  change('controlToggle', true);
  await waitUntil(isOffered);
  assert.match(element('controlHelperUpdateText').textContent, /1\.0\.59 is installed/);

  change('controlToggle', false);
  helper.health.version = '1.0.60';
  change('controlToggle', true);
  await helperFound();
  assert.equal(isOffered(), false);
});

test('a helper that stops during control is reported to both people and found again', async () => {
  const first = await startControlled();
  first.stop();
  await settle();
  assert.deepEqual(fakeSocket.last('control:helper-state').payload, { roomId: 'ux-room', available: false });
  assert.equal(element('controlHelperAlert').style.display, 'block');
  assert.equal(element('controlHelperAlertTitle').textContent, 'Control Helper Not Answering');
  assert.equal(element('controlHelperRunningIndicator').style.display, 'none');

  helper = new FakeHelper();
  const second = helper;
  remoteInput({ type: 'mouse_click', button: 'left' });
  await waitUntil(() => second.webSocket);
  assert.deepEqual(fakeSocket.last('control:helper-state').payload, { roomId: 'ux-room', available: true });
  assert.equal(element('controlHelperAlert').style.display, 'none');
  assert.equal(element('controlHelperAlertTitle').textContent, 'Native Helper Required');
  assert.deepEqual(second.inputs(), [], 'a click from the pause must not land later');
  remoteInput({ type: 'mouse_click', button: 'left' });
  assert.deepEqual(second.inputs(), [{ type: 'mouse_click', button: 'left' }]);
});

test('without a WebSocket a failed request shows that the helper is gone, also to a viewer that takes control later', async () => {
  await startControlled({ useWebSocket: false });
  helper = null;
  remoteInput({ type: 'mouse_click', button: 'left' });
  await settle();
  assert.equal(fakeSocket.last('control:helper-state').payload.available, false);
  fakeSocket.sent = [];
  fakeSocket.receive('control:controller-joined', { controllerId: 'viewer-2', reconnected: false });
  assert.equal(fakeSocket.last('control:helper-state').payload.available, false);
});

test('the emergency stop is shown, can be lifted here, and is looked for after a rejected input', async () => {
  const running = await startControlled();
  assert.equal(isNoticeShown('emergencyStopNotice'), false);
  running.health.emergencyStop = true;
  const checks = running.healthChecks;
  for (let index = 0; index < 5; index += 1) {
    running.webSocket.onmessage({ data: '{"status":"error","error":"Injection failed or rejected"}\n' });
  }
  await settle();
  assert.equal(running.healthChecks, checks + 1, 'one question, not one for each rejected event');
  assert.equal(isNoticeShown('emergencyStopNotice'), true);

  remoteInput({ type: 'reset_emergency_stop' });
  remoteInput({ a: { type: 'reset_emergency_stop' }, type: 'text', text: 'hi' });
  assert.deepEqual(running.inputs(), [{ type: 'text', text: 'hi' }], 'a viewer cannot lift it');

  running.health.emergencyStop = false;
  element('btnResetEmergencyStop').click();
  await settle();
  assert.deepEqual(running.inputs().at(-1), { type: 'reset_emergency_stop' });
  running.webSocket.onmessage({ data: '{"status":"ok","emergencyStop":false}\n' });
  assert.equal(isNoticeShown('emergencyStopNotice'), false);
});

test('without a WebSocket the emergency stop is lifted with a request', async () => {
  helper = new FakeHelper();
  helper.isWebSocketAllowed = false;
  helper.health.emergencyStop = true;
  element('controlToggle').checked = true;
  await startAndJoin();
  await helperFound();
  assert.equal(isNoticeShown('emergencyStopNotice'), true);
  helper.health.emergencyStop = false;
  element('btnResetEmergencyStop').click();
  await settle();
  assert.deepEqual(helper.posts.filter((post) => post.path === '/input'), [{ path: '/input', body: { type: 'reset_emergency_stop' } }]);
  await waitUntil(() => !isNoticeShown('emergencyStopNotice'));
});

test('a refusal in the helper window says when the page can ask again', async () => {
  helper = new FakeHelper();
  helper.health.authorized = false;
  helper.replies['/authorize'] = { status: 403, body: { success: false, authorized: false, error: 'denied_recently', retryAfterSeconds: 42 } };
  await waitUntil(() => {
    element('btnLaunchControlHelper').click(); // allows the page to ask, whatever happened before
    return helper.posts.length > 0;
  });
  await settle();
  assert.match(window.document.body.textContent, /You refused this site in the helper window\. You can be asked again in 42 s\./);
});

test('control of another studio camera is not shown as control of this PC', async () => {
  await startAndJoin();
  fakeSocket.receive('control:state', { enabled: true, hasController: true, controllerId: 'viewer-1', senderId: 'other-camera' });
  assert.equal(element('controlToggle').checked, false);
  fakeSocket.receive('control:state', { enabled: true, hasController: false, controllerId: null, senderId: fakeSocket.id });
  assert.equal(element('controlToggle').checked, true);
});

test('after its own reconnect the page lets the controller named in the join answer through', async () => {
  const running = await startControlled();
  fakeSocket.receive('disconnect', 'transport close');
  window.dispatchEvent(new window.Event('online'));
  fakeSocket.receive('connect');
  await settle();
  fakeSocket.last('room:join').acknowledge({
    success: true, mediaMode: 'webrtc', hasPeer: false, senderToken: 'token-1',
    controlState: { enabled: true, hasController: true, controllerId: 'viewer-9', inGrace: false }
  });
  await settle();
  running.frames = [];
  remoteInput({ type: 'key_tap', code: 'KeyA' }, 'viewer-1');
  remoteInput({ type: 'key_tap', code: 'KeyB' }, 'viewer-9');
  assert.deepEqual(running.inputs(), [{ type: 'key_tap', code: 'KeyB' }]);
});

test('hand-over to the background service: it gets the token and the PIN, and the page ends without an error', async () => {
  const running = await startControlled();
  running.health.nativeStream = { running: false, handover: true };
  fakeSocket.receive('control:controller-joined', { controllerId: 'viewer-1', reconnected: true }); // reads the health again
  await settle();
  element('btnNativeScreenService').click();
  await settle();
  const start = running.posts.find((post) => post.path === '/screen/start');
  assert.equal(start.body.roomId, 'ux-room');
  assert.equal(start.body.senderToken, 'token-1');
  assert.equal(start.body.controlPin, '373288');
  running.health.nativeStream = { running: true, roomJoined: true, handover: true, roomId: 'ux-room' };
  fakeSocket.receive('sender:evicted', {});
  await settle();
  assert.equal(element('statusText').textContent, 'Vision ended');
  assert.equal(element('errorAlert').textContent, '');
  assert.equal(isNoticeShown('backgroundScreenNotice'), true);
  fakeSocket.connected = true;
});

test('a room taken by the background service of this PC is taken back once', async () => {
  helper = new FakeHelper();
  helper.health.nativeStream = { running: true, roomJoined: true, handover: true, roomId: 'ux-room' };
  const busy = { success: false, error: 'Room already has an active sender.', code: 'SENDER_BUSY' };
  const joinCount = () => fakeSocket.sent.filter((message) => message.event === 'room:join').length;
  fakeSocket.sent = [];
  await start();
  fakeSocket.last('room:join').acknowledge(busy);
  await settle();
  assert.equal(helper.posts.filter((post) => post.path === '/screen/stop').length, 1);
  await waitUntil(() => joinCount() === 2);
  fakeSocket.last('room:join').acknowledge(busy);
  await settle();
  assert.equal(helper.posts.filter((post) => post.path === '/screen/stop').length, 1, 'somebody else has the room now');
  assert.match(element('errorAlert').textContent, /Another Caster is already streaming/);
  assert.equal(element('statusText').textContent, 'Vision ended');
});
