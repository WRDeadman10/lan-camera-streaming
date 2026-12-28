/**
 * @file viewer-ux.test.js
 * Runs the real viewer page script under jsdom with a fake server and media connection: what a viewer sees while waiting,
 * watching, controlling and after something went wrong.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.resolve(__dirname, '../src/public/viewer.html'), 'utf8');
const { window } = new JSDOM(html, { url: 'http://localhost:3000/viewer?room=ux-room&pin=pin12345', pretendToBeVisual: true });
const { document } = window;

class FakeSocket {
  constructor() {
    this.id = 'viewer-socket';
    this.connected = true;
    this.handlers = new Map();
    this.sent = [];
  }

  on(event, handler) {
    this.handlers.set(event, [...(this.handlers.get(event) || []), handler]);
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

  receive(event, payload) {
    for (const handler of this.handlers.get(event) || []) {
      handler(payload);
    }
  }

  take(event) {
    const messages = this.sent.filter((message) => message.event === event);
    this.sent = this.sent.filter((message) => message.event !== event);
    return messages;
  }

  controlInputs() {
    return this.take('control:input').map((message) => message.payload.event);
  }
}

class FakePeerConnection {
  constructor() {
    this.connectionState = 'new';
    FakePeerConnection.last = this;
  }

  async setRemoteDescription() {}

  async createAnswer() {
    return { type: 'answer', sdp: 'v=0' };
  }

  async setLocalDescription() {}

  async getStats() {
    return new Map();
  }

  change(state) {
    this.connectionState = state;
    this.onconnectionstatechange();
  }

  close() {
    this.connectionState = 'closed';
  }
}

function installGlobal(name, value) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

const socket = new FakeSocket();
let isSoundAllowed = true;
const mediaPrototype = window.HTMLMediaElement.prototype;
Object.defineProperty(mediaPrototype, 'srcObject', { value: null, writable: true });
mediaPrototype.pause = () => {};
mediaPrototype.load = () => {};
mediaPrototype.play = async function play() {
  if (!isSoundAllowed && !this.muted) {
    throw Object.assign(new Error('play() needs a user gesture'), { name: 'NotAllowedError' });
  }
};
window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage: () => {}, clearRect: () => {} });
installGlobal('window', window);
installGlobal('document', document);
installGlobal('navigator', window.navigator);
installGlobal('localStorage', window.localStorage);
installGlobal('sessionStorage', window.sessionStorage);
installGlobal('Image', window.Image);
installGlobal('io', () => socket);
installGlobal('RTCPeerConnection', FakePeerConnection);
installGlobal('RTCSessionDescription', class {});
installGlobal('fetch', async () => ({ ok: true, status: 200, json: async () => ({ iceServers: [] }) }));
const sleep = ((start) => (ms) => new Promise((resolve) => start(resolve, ms)))(globalThis.setTimeout);
// The page's own timers run for as long as the page is open and would keep this process alive.
for (const name of ['setInterval', 'setTimeout']) {
  const start = globalThis[name];
  installGlobal(name, (...args) => start(...args).unref());
}
for (const name of ['log', 'warn', 'error']) {
  console[name] = () => {};
}

await import('../src/public/js/viewer.js');

test.after(() => window.close());

const element = (id) => document.getElementById(id);
const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
const isShown = (id) => element(id).style.display !== 'none';
const stream = { getTracks: () => [{}, {}], getAudioTracks: () => [{}] };

function answerJoin(response) {
  const [join] = socket.take('room:join').slice(-1);
  assert.ok(join, 'the page asked to join');
  join.acknowledge(response);
}

function leave() {
  if (!element('btnLeave').disabled) {
    element('btnLeave').click();
  }
  socket.sent = [];
}

function join({ hasPeer = true, enabled = false } = {}) {
  leave();
  element('roomId').value = 'ux-room';
  element('accessPin').value = 'pin12345';
  element('btnJoin').click();
  answerJoin({ success: true, mediaMode: element('mediaMode').value, hasPeer, controlState: { enabled } });
}

async function goLive(options) {
  join(options);
  socket.receive('webrtc:offer', { type: 'offer', sdp: 'v=0', senderId: 'sender-1' });
  await settle();
  const peer = FakePeerConnection.last;
  peer.ontrack({ streams: [stream] });
  peer.change('connected');
  await settle();
  return peer;
}

async function takeControl() {
  await goLive({ enabled: true });
  element('btnHudControl').click();
  element('controlCredentialInput').value = '123456';
  element('btnSubmitControl').click();
  socket.take('control:request-lease')[0].acknowledge({ success: true, controllerToken: 'token' });
  await settle();
  socket.sent = [];
}

function setFullscreenElement(value) {
  Object.defineProperty(document, 'fullscreenElement', { value, configurable: true });
  document.dispatchEvent(new window.Event('fullscreenchange'));
}

function press(code, options = {}) {
  const event = new window.KeyboardEvent('keydown', { code, key: code, bubbles: true, cancelable: true, ...options });
  document.body.dispatchEvent(event);
  return event;
}

test('waiting for a sender is explained, without tools for a picture that does not exist, and can be left', async () => {
  assert.equal(isShown('floatingZoomControls'), false, 'no zoom buttons over the join form');
  join({ hasPeer: false });
  assert.equal(element('overlayTitle').textContent, 'Waiting for the Caster');
  assert.equal(isShown('videoOverlay'), true);
  for (const id of ['overlayJoinForm', 'btnOverlayReconnect', 'streamVitalsBar', 'floatingZoomControls']) {
    assert.equal(isShown(id), false, `${id} is hidden while waiting`);
  }
  assert.equal(isShown('viewerSidebarPane'), true, 'the Leave button stays reachable');

  socket.receive('peer:joined', { peerId: 'sender-1' });
  assert.equal(element('overlayTitle').textContent, 'Apparating to the Caster...');

  socket.receive('webrtc:offer', { type: 'offer', sdp: 'v=0', senderId: 'sender-1' });
  await settle();
  FakePeerConnection.last.ontrack({ streams: [stream] });
  FakePeerConnection.last.change('connected');
  await settle();
  assert.equal(isShown('videoOverlay'), false);
  assert.equal(isShown('floatingZoomControls'), true);
  FakePeerConnection.last.change('disconnected');
  assert.equal(element('overlayTitle').textContent, 'Connection Interrupted');
  assert.equal(isShown('viewerSidebarPane'), true, 'a lost connection must not take the Leave button away');
});

test('when the browser blocks sound the picture starts muted and the page says how to turn the sound on', async () => {
  isSoundAllowed = false;
  await goLive();
  isSoundAllowed = true;
  assert.equal(element('remoteVideo').muted, true);
  assert.match(element('infoAlert').textContent, /Sound is off/);
  assert.equal(element('btnHudAudio').title, 'Sonorus (unmute sound)');

  element('btnHudAudio').click();
  element('remoteVideo').dispatchEvent(new window.Event('volumechange'));
  assert.equal(element('remoteVideo').muted, false);
  assert.equal(element('infoAlert').textContent, '');
});

test('a muted start is not blamed on the sound when the sender has none', async () => {
  leave();
  isSoundAllowed = false;
  element('remoteVideo').muted = false;
  join();
  socket.receive('webrtc:offer', { type: 'offer', sdp: 'v=0', senderId: 'sender-1' });
  await settle();
  FakePeerConnection.last.ontrack({ streams: [{ getTracks: () => [{}], getAudioTracks: () => [] }] });
  FakePeerConnection.last.change('connected');
  await settle();
  isSoundAllowed = true;
  assert.equal(element('infoAlert').textContent, '');
  assert.equal(element('btnHudAudio').disabled, true);
  element('remoteVideo').muted = false;
  element('remoteVideo').dispatchEvent(new window.Event('volumechange'));
});

test('another studio camera that joins or stops does not cover the running picture', async () => {
  await goLive();
  socket.receive('peer:joined', { peerId: 'sender-2' });
  assert.equal(element('statusText').textContent, 'Vision Live');
  socket.receive('stream:state', { state: 'stopped' });
  socket.receive('peer:left', { role: 'sender', peerId: 'sender-2' });
  assert.equal(isShown('videoOverlay'), false);
  assert.equal(element('statusText').textContent, 'Vision Live');
  assert.equal(element('remoteVideo').srcObject, stream);
});

test('Stop on the sender is reported as such, also after the leave that follows it', async () => {
  const peer = await goLive();
  socket.receive('stream:state', { state: 'stopped' });
  peer.change('disconnected');
  socket.receive('peer:left', { role: 'sender', peerId: 'sender-1' });
  assert.equal(element('overlayTitle').textContent, 'The vision has ended');
  assert.equal(element('remoteVideo').srcObject, null);

  await goLive();
  socket.receive('peer:left', { role: 'sender', peerId: 'sender-1' });
  assert.equal(element('overlayTitle').textContent, 'The Caster vanished');
});

test('an outdated PIN ends the automatic rejoin and leads back to an empty PIN field', async () => {
  join({ hasPeer: false });
  socket.receive('connect');
  answerJoin({ success: false, error: 'Invalid access PIN', code: 'INVALID_PIN' });
  assert.equal(isShown('overlayJoinForm'), true);
  assert.equal(element('overlayAccessPin').value, '');
  assert.equal(document.activeElement, element('overlayAccessPin'));
  assert.match(element('overlayErrorAlert').textContent, /PIN has changed/);
  assert.equal(window.sessionStorage.getItem('lancam_last_pin'), null);
  socket.receive('connect');
  assert.equal(socket.take('room:join').length, 0, 'the refused PIN is not sent again');
});

test('a rejoin with a new PIN keeps a direct picture that still runs', async () => {
  const peer = await goLive();
  socket.receive('connect');
  answerJoin({ success: false, error: 'Invalid access PIN', code: 'INVALID_PIN' });
  assert.equal(peer.connectionState, 'connected');
  assert.equal(element('remoteVideo').srcObject, stream);
  assert.match(element('errorAlert').textContent, /PIN has changed/);
});

test('leaving shows the join form with the last room, and an emptied field is not refilled', () => {
  join();
  socket.receive('room:participants', { senders: [{ id: 'sender-1', name: 'S' }], viewers: [{ id: socket.id, name: 'V' }] });
  assert.equal(element('rosterCount').textContent, '2');
  leave();
  assert.equal(isShown('overlayJoinForm'), true);
  assert.equal(isShown('btnOverlayReconnect'), false);
  assert.equal(isShown('rosterCard'), false);
  assert.equal(element('overlayRoomId').value, 'ux-room');

  element('roomId').value = '';
  element('btnJoin').click();
  assert.equal(element('overlayErrorAlert').textContent, 'Please enter the Chamber ID.');
  assert.equal(socket.take('room:join').length, 0);
});

test('fallback mode: the picture returns when the sender returns, and late frames do not hide the message', () => {
  leave();
  element('mediaMode').value = 'tunnel-relay';
  join();
  const frame = new Uint8Array([1, 2, 3]);
  globalThis.URL.createObjectURL = () => 'blob:frame';
  socket.receive('tunnel:frame', frame);
  assert.equal(isShown('videoOverlay'), false);

  socket.receive('peer:left', { role: 'sender', peerId: 'sender-1' });
  socket.receive('tunnel:frame', frame);
  assert.equal(element('overlayTitle').textContent, 'The Caster vanished');
  assert.equal(isShown('videoOverlay'), true, 'a frame that was still on the way is ignored');

  socket.receive('peer:joined', { peerId: 'sender-2' });
  assert.equal(element('overlayTitle').textContent, 'Apparating to the Caster...');
  socket.receive('tunnel:frame', frame);
  assert.equal(isShown('videoOverlay'), false);
  assert.match(element('statusText').textContent, /^Vision Live/);
  leave();
  element('mediaMode').value = 'webrtc';
});

test('the control dialog follows the switch of the sender, and Show reveals the PIN', async () => {
  await goLive({ enabled: false });
  element('btnHudControl').click();
  assert.match(element('controlModalStatus').textContent, /has not turned on remote control/);
  assert.equal(element('btnSubmitControl').disabled, true);
  socket.receive('control:state', { enabled: true });
  assert.equal(element('controlModalStatus').textContent, '');
  assert.equal(element('btnSubmitControl').disabled, false);

  element('btnToggleControlCred').click();
  assert.equal(element('controlCredentialInput').type, 'text');
  socket.receive('peer:left', { role: 'sender', peerId: 'sender-1' });
  assert.equal(isShown('controlModal'), false);
});

test('in fullscreen the control and chat buttons are inside the fullscreen element, afterwards back in the page', async () => {
  await takeControl();
  const ids = ['mobileControlToolbar', 'btnToolbarExpand', 'mobileModifierBar', 'shortcutsSheet', 'controlModal', 'chatFloatingBtn', 'chatDrawer'];
  setFullscreenElement(element('videoWrapper'));
  for (const id of ids) {
    assert.equal(element(id).parentNode, element('videoWrapper'), id);
  }
  element('btnToolbarCollapse').click();
  socket.receive('control:state', { enabled: true });
  assert.equal(element('mobileControlToolbar').classList.contains('collapsed'), true, 'a state update does not open the toolbar again');
  setFullscreenElement(null);
  for (const id of ids) {
    assert.equal(element(id).parentNode, document.body, id);
  }
});

test('a click in the zoomed picture lands on the content under the pointer', async () => {
  await takeControl();
  const video = element('remoteVideo');
  Object.defineProperty(video, 'videoWidth', { value: 1000, configurable: true });
  Object.defineProperty(video, 'videoHeight', { value: 500, configurable: true });
  element('videoWrapper').getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 500, width: 1000, height: 500 });
  // As in a browser: the box of the video element itself grows with the zoom.
  video.getBoundingClientRect = () => ({ left: -150, top: -75, right: 1150, bottom: 575, width: 1300, height: 650 });
  element('btnFloatingZoomIn').click(); // 1.3x around the centre
  video.dispatchEvent(new window.MouseEvent('pointerdown', { clientX: 760, clientY: 250, bubbles: true, cancelable: true }));
  const [move, down] = socket.controlInputs();
  assert.ok(Math.abs(move.x - 0.7) < 1e-6 && Math.abs(move.y - 0.5) < 1e-6, `expected 0.7/0.5, got ${move.x}/${move.y}`);
  assert.deepEqual(down, { type: 'mouse_down', button: 'left' });
  element('btnFloatingZoomReset').click();
});

test('forwarded keys do not act on the browser, and Ctrl+Alt+Shift+Q gives control back', async () => {
  await takeControl();
  for (const code of ['F5', 'Slash', 'Enter', 'KeyA']) {
    assert.equal(press(code).defaultPrevented, true, code);
  }
  assert.equal(press('Escape').defaultPrevented, false, 'Escape keeps its way out of fullscreen');
  assert.equal(socket.controlInputs().filter((event) => event.type === 'key_down').length, 5);

  press('KeyQ', { ctrlKey: true, altKey: true, shiftKey: true });
  assert.equal(socket.take('control:release').length, 1);
  assert.equal(isShown('hudControlPill'), false);
});

test('losing control is explained in words and unlocks mirror and rotate', async () => {
  element('btnHudFlipH').click();
  await takeControl();
  assert.equal(element('btnHudFlipH').disabled, true);
  assert.doesNotMatch(element('remoteVideo').style.transform, /scaleX/, 'clicks are translated for an unmirrored picture');
  socket.receive('control:revoked', { reason: 'revoked_by_host' });
  assert.equal(element('infoAlert').textContent, 'The Caster ended your remote control.');
  assert.equal(element('errorAlert').textContent, '');
  assert.equal(element('btnHudFlipH').disabled, false);
});

test('phone keyboard: the second tap can focus the input, Ctrl plus a letter is a shortcut, dismissing lifts Ctrl', async () => {
  await takeControl();
  const input = element('mobileKeyboardInput');
  let displayAtFocus = null;
  input.addEventListener('focus', () => {
    displayAtFocus = element('mobileModifierBar').style.display;
  });
  element('btnToolbarKeyboard').click();
  assert.equal(displayAtFocus, null, 'the first tap shows the key bar only');
  element('btnToolbarKeyboard').click();
  assert.equal(displayAtFocus, 'flex', 'a hidden input cannot take the focus');

  const mouseDown = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
  element('btnModCtrl').dispatchEvent(mouseDown);
  assert.equal(mouseDown.defaultPrevented, true, 'the input keeps the focus');
  element('btnModCtrl').click();
  input.value += 'c';
  input.dispatchEvent(new window.InputEvent('input', { data: 'c' }));
  element('btnDismissKeyboard').click();
  element('btnDismissKeyboard').click();
  assert.deepEqual(socket.controlInputs(), [
    { type: 'key_down', code: 'ControlLeft' },
    { type: 'key_tap', code: 'KeyC' },
    { type: 'key_up', code: 'ControlLeft' }
  ]);
  assert.equal(element('btnModCtrl').getAttribute('aria-pressed'), 'false');
});

class FakeChannel {
  constructor() {
    this.label = 'lancam-control';
    this.readyState = 'open';
    this.bufferedAmount = 0;
    this.sent = [];
  }

  send(text) {
    this.sent.push(JSON.parse(text));
  }

  close() {
    this.readyState = 'closed';
  }

  take() {
    return this.sent.splice(0).filter((message) => message.type !== 'clipboard_subscribe');
  }
}

async function takeControlDirectly() {
  await takeControl();
  const channel = new FakeChannel();
  FakePeerConnection.last.ondatachannel({ channel });
  return channel;
}

const isControlling = () => isShown('hudControlPill');

function mouse(type, options = {}) {
  const event = new window.MouseEvent(type, { clientX: 500, clientY: 250, bubbles: true, cancelable: true, ...options });
  element('remoteVideo').dispatchEvent(event);
  return event;
}

function touch(type, points, changed = points) {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  const toTouch = ([clientX, clientY]) => ({ clientX, clientY });
  event.touches = points.map(toTouch);
  event.changedTouches = changed.map(toTouch);
  element('videoWrapper').dispatchEvent(event);
}

const buttonEvents = () => socket.controlInputs().filter((event) => event.button).map((event) => `${event.type} ${event.button}`);

function loseConnectionAndRejoin({ enabled = true } = {}) {
  socket.receive('disconnect', 'transport close');
  socket.receive('connect');
  answerJoin({ success: true, mediaMode: 'webrtc', hasPeer: true, controlState: { enabled } });
}

test('control is resumed with the token; no answer is asked again, a refusal is explained', async () => {
  await takeControl();
  loseConnectionAndRejoin();
  const [first] = socket.take('control:request-lease');
  assert.equal(first.payload.controllerToken, 'token');
  first.acknowledge(undefined);
  await sleep(2100);
  const [second] = socket.take('control:request-lease');
  assert.equal(second.payload.controllerToken, 'token', 'silence does not use the token up');
  second.acknowledge({ success: true, reconnected: true, controllerToken: 'token' });
  assert.equal(isControlling(), true);

  loseConnectionAndRejoin();
  const [third] = socket.take('control:request-lease');
  element('controlCredentialInput').value = '123456';
  element('btnSubmitControl').click();
  assert.equal(socket.take('control:request-lease')[0].payload.controllerToken, 'token', 'the PIN dialog names the former controller too');
  third.acknowledge({ success: false, error: 'Another viewer is currently controlling this computer.' });
  assert.match(element('infoAlert').textContent, /ended with the lost connection/);
  assert.equal(isControlling(), false);
  loseConnectionAndRejoin();
  assert.equal(socket.take('control:request-lease').length, 0, 'a refused token is not sent again');
});

test('control that was switched off during the interruption is reported', async () => {
  await takeControl();
  loseConnectionAndRejoin({ enabled: false });
  assert.equal(socket.take('control:request-lease').length, 0);
  assert.match(element('infoAlert').textContent, /ended with the lost connection/);
});

test('a sender that continues on another connection keeps the viewer in control and gets a release', async () => {
  const channel = await takeControlDirectly();
  socket.receive('peer:left', { role: 'sender', peerId: 'sender-1', replaced: true });
  assert.equal(channel.take().at(-1).type, 'release_all');
  assert.deepEqual(socket.controlInputs(), [{ type: 'release_all' }], 'the new sender is reached through the server');
  socket.receive('control:state', { enabled: true, hasController: true, controllerId: socket.id });
  assert.equal(isControlling(), true);
});

test('input takes the direct channel only while the connection is up', async () => {
  const channel = await takeControlDirectly();
  const peer = FakePeerConnection.last;
  press('KeyA');
  assert.deepEqual(channel.take(), [{ type: 'key_down', code: 'KeyA' }]);
  assert.deepEqual(socket.controlInputs(), []);

  peer.change('disconnected'); // the channel itself still says "open"
  assert.deepEqual(socket.controlInputs(), [{ type: 'release_all' }]);
  press('KeyB');
  assert.deepEqual(socket.controlInputs(), [{ type: 'key_down', code: 'KeyB' }]);
  assert.deepEqual(channel.take(), []);

  peer.change('connected');
  press('KeyC');
  assert.deepEqual(channel.take(), [{ type: 'release_all' }, { type: 'key_down', code: 'KeyC' }]);

  socket.id = 'viewer-socket-2'; // the sender still knows this channel by the former id and blocks it
  press('KeyD');
  socket.id = 'viewer-socket';
  assert.deepEqual(channel.take(), []);
  assert.deepEqual(socket.controlInputs(), [{ type: 'key_down', code: 'KeyD' }]);
});

test('a congested channel gets only the newest pointer position, right before the click', async () => {
  const channel = await takeControlDirectly();
  channel.bufferedAmount = 100000;
  mouse('pointermove', { clientX: 100 });
  await sleep(20);
  mouse('pointermove', { clientX: 200 });
  assert.deepEqual(channel.take(), []);
  mouse('pointerdown', { clientX: 200, buttons: 1 });
  const sent = channel.take();
  assert.deepEqual(sent.map((event) => event.type), ['mouse_move', 'mouse_down']);
  assert.ok(Math.abs(sent[0].x - 0.2) < 0.01, `at ${sent[0].x}`);
  mouse('pointerup', { clientX: 200 });
});

test('mouse: every button is pressed and lifted on its own, unknown buttons are ignored', async () => {
  await takeControl();
  const captured = [];
  element('remoteVideo').setPointerCapture = (pointerId) => captured.push(pointerId);
  mouse('pointerdown', { button: 0, buttons: 1 });
  mouse('pointermove', { button: 2, buttons: 3 });
  mouse('pointermove', { button: 0, buttons: 2 });
  mouse('pointerup', { button: 2, buttons: 0 });
  assert.deepEqual(buttonEvents(), ['mouse_down left', 'mouse_down right', 'mouse_up left', 'mouse_up right']);
  assert.equal(captured.length, 1);

  mouse('pointerdown', { button: 3, buttons: 8 });
  mouse('pointerup', { button: 3, buttons: 0 });
  assert.equal(mouse('mouseup', { button: 3 }).defaultPrevented, true, 'the browser must not go back');
  mouse('pointerdown', { button: 4, buttons: 16 });
  mouse('pointerup', { button: 4, buttons: 0 });
  mouse('pointerdown', { button: 5, buttons: 32 });
  mouse('pointerup', { button: 5, buttons: 0 });
  assert.deepEqual(buttonEvents(), ['mouse_down mouse4', 'mouse_up mouse4', 'mouse_down mouse5', 'mouse_up mouse5']);

  mouse('pointermove', { buttons: 1 });
  assert.deepEqual(buttonEvents(), [], 'a button pressed outside the picture is not a click in it');
  delete element('remoteVideo').setPointerCapture;
});

test('mouse: a drag that the browser breaks off does not leave the button pressed', async () => {
  await takeControl();
  for (const ending of ['pointercancel', 'lostpointercapture']) {
    mouse('pointerdown', { button: 0, buttons: 1 });
    mouse(ending);
    mouse(ending);
    assert.deepEqual(buttonEvents(), ['mouse_down left', 'mouse_up left'], ending);
  }
});

test('phone: a double-tap drag ends with a second finger, a cancelled touch, or the end of control', async () => {
  await takeControl();
  const startDrag = () => {
    element('videoWrapper').dispatchEvent(new window.Event('touchcancel'));
    touch('touchstart', [[300, 200]]);
    touch('touchend', [], [[300, 200]]);
    socket.sent = [];
    touch('touchstart', [[300, 200]]);
    assert.deepEqual(buttonEvents(), ['mouse_down left']);
  };
  const pause = () => sleep(350); // the page ignores taps for a moment after two fingers

  startDrag();
  touch('touchstart', [[300, 200], [400, 200]]);
  assert.deepEqual(buttonEvents(), ['mouse_up left']);
  touch('touchend', [[300, 200]], [[400, 200]]);
  touch('touchend', [], [[300, 200]]);
  assert.deepEqual(buttonEvents(), []);
  await pause();

  startDrag();
  touch('touchcancel', [], [[300, 200]]);
  assert.deepEqual(buttonEvents(), ['mouse_up left']);
  touch('touchstart', [[300, 200]]);
  touch('touchcancel', [], [[300, 200]]);
  await sleep(550);
  assert.deepEqual(buttonEvents(), [], 'no right click from a touch that was taken away');

  startDrag();
  socket.receive('control:revoked', { reason: 'revoked_by_host' });
  await takeControl();
  touch('touchstart', [[300, 200]]);
  touch('touchend', [], [[300, 200]]);
  assert.deepEqual(buttonEvents(), ['mouse_click left'], 'the next session starts clean');
});

test('the wheel is sent as the DOM reports it, and two fingers moving up scroll the same way as the wheel down', async () => {
  await takeControl();
  element('remoteVideo').dispatchEvent(new window.WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
  assert.equal(socket.controlInputs()[0].deltaY, 120);
  touch('touchstart', [[300, 300], [350, 300]]);
  touch('touchmove', [[300, 260], [350, 260]]);
  const [wheel] = socket.controlInputs().filter((event) => event.type === 'mouse_wheel');
  assert.ok(wheel.deltaY > 0, `deltaY ${wheel.deltaY}`);
  touch('touchend', [], [[300, 260], [350, 260]]);
  await sleep(350);
});

test('the emergency stop keys of the remote PC cannot be pressed from here', async () => {
  await takeControl();
  assert.equal(document.querySelector('[data-special-key="Pause"]'), null);
  assert.equal(press('Pause').defaultPrevented, true);
  press('Escape', { ctrlKey: true, altKey: true, shiftKey: true });
  assert.deepEqual(socket.controlInputs(), []);

  for (const id of ['btnModCtrl', 'btnModAlt', 'btnModShift']) {
    element(id).click();
  }
  document.querySelector('[data-special-key="Escape"]').click();
  assert.deepEqual(socket.controlInputs().map((event) => event.code), ['ControlLeft', 'AltLeft', 'ShiftLeft']);
  element('btnModShift').click();
  document.querySelector('[data-special-key="Escape"]').click();
  assert.deepEqual(socket.controlInputs().map((event) => `${event.type} ${event.code}`), ['key_up ShiftLeft', 'key_tap Escape']);
});

test('the viewer learns that the remote PC does not receive its input, and when it does again', async () => {
  await takeControl();
  socket.receive('control:helper-state', { available: false });
  assert.match(element('infoAlert').textContent, /helper on the remote PC is not answering/);
  socket.receive('control:helper-state', { available: true });
  assert.match(element('infoAlert').textContent, /Remote control active/);
  leave();
  socket.receive('control:helper-state', { available: false });
  assert.doesNotMatch(element('infoAlert').textContent, /helper/);
});

test('switching the studio camera ends control with its own explanation', async () => {
  await takeControl();
  socket.receive('control:revoked', { reason: 'camera_switched' });
  assert.equal(element('infoAlert').textContent, 'Remote control ended because another camera was selected.');
});

test('a viewer thrown out by the super admin returns to the join form, learns why and does not rejoin', async () => {
  leave();
  await goLive();
  socket.take('room:join');
  socket.receive('room:expelled', { reason: 'kicked', roomId: 'ux-room' });
  assert.equal(element('statusText').textContent, 'Banished');
  assert.match(element('overlayErrorAlert').textContent, /banished you/);
  assert.equal(element('btnJoin').disabled, false);
  assert.equal(socket.take('room:join').length, 0);
});
