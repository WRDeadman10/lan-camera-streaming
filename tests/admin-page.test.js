import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.resolve(__dirname, '../src/public/admin.html'), 'utf8');
const { window } = new JSDOM(html, { url: 'http://localhost:3000/admin', pretendToBeVisual: true });

const sockets = [];
class FakeSocket {
  constructor(options) {
    this.options = options;
    this.handlers = new Map();
    this.sent = [];
    this.connected = true;
    sockets.push(this);
  }

  on(eventName, handler) {
    this.handlers.set(eventName, handler);
  }

  off() {
    this.handlers.clear();
  }

  disconnect() {
    this.connected = false;
  }

  timeout() {
    return this;
  }

  emit(eventName, payload, callback) {
    this.sent.push({ eventName, payload, callback });
  }

  receive(eventName, payload) {
    this.handlers.get(eventName)(payload);
  }

  credentials() {
    let credentials = null;
    this.options.auth((value) => {
      credentials = value;
    });
    return credentials;
  }
}

const openedUrls = [];
window.open = (url) => {
  openedUrls.push(url);
  return {};
};
global.window = window;
global.document = window.document;
global.sessionStorage = window.sessionStorage;
global.localStorage = window.localStorage;
global.io = (namespace, options) => new FakeSocket(options);

const { describeDevice, formatDuration } = await import('../src/public/js/admin.js');

const element = (id) => window.document.getElementById(id);
const currentSocket = () => sockets[sockets.length - 1];
const buttonByText = (text) => Array.from(window.document.querySelectorAll('button')).find((button) => button.textContent === text);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function submitPassword(password) {
  element('adminPassword').value = password;
  element('adminLoginForm').dispatchEvent(new window.Event('submit', { cancelable: true, bubbles: true }));
}

const now = 10_000_000;
const state = {
  server: { version: '1.0.0', now, uptimeSeconds: 120, memoryMb: 80, hosted: false },
  rooms: [{
    id: 'dungeon', mediaMode: 'webrtc', isStudio: false, createdAt: now - 60000, isControlEnabled: true, hasController: true, chatMessages: 2, mjpegReaders: 1, rtspReaders: 0,
    members: [
      { id: 's1', address: '10.0.0.1', userAgent: '', connectedAt: now - 60000, role: 'sender', name: 'Severus', isActiveSender: true, isController: false, isSuperAdmin: false },
      { id: 'v1', address: '10.0.0.2', userAgent: '', connectedAt: now, role: 'viewer', name: '<img src=x>', isActiveSender: false, isController: true, isSuperAdmin: false }
    ]
  }],
  calls: [{
    id: 'family-abc', startedAt: now - 60000,
    members: [{ id: 'c1', name: '<b>Asha</b>', media: { hasCamera: true, isMicOn: false, canFlip: true, facing: 'environment' }, address: '10.0.0.4', userAgent: '', connectedAt: now }]
  }],
  idleConnections: [],
  keptOut: [{ id: 7, roomId: 'dungeon', role: 'sender', name: 'Background screen', address: '10.0.0.3', userAgent: '', expelledAt: now - 60000, lastAttemptAt: now, attempts: 12 }],
  visitors: [{ address: '10.0.0.2', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140 Safari/537', page: 'viewer', visits: 1, firstSeenAt: now, lastSeenAt: now }],
  activity: [{ type: 'joined', at: now, roomId: 'dungeon', role: 'viewer', name: 'Draco', address: '10.0.0.2' }]
};

test('the gate explains a refusal and never stores the password', () => {
  currentSocket().receive('connect_error', { data: { code: 'NOT_CONFIGURED', retryAfterSeconds: 0 } });
  assert.match(element('errorAlert').textContent, /SUPER_ADMIN_PASSWORD/);

  submitPassword('wrong');
  assert.deepEqual(currentSocket().credentials(), { password: 'wrong' });
  currentSocket().receive('connect_error', { data: { code: 'WRONG_PASSWORD', retryAfterSeconds: 0 } });
  assert.match(element('errorAlert').textContent, /wrong password/);
  assert.equal(element('adminDashboard').hidden, true);

  submitPassword('right');
  currentSocket().receive('admin:session', { token: 'token-1' });
  assert.equal(element('adminDashboard').hidden, false);
  assert.equal(element('adminPassword').value, '');
  assert.deepEqual(currentSocket().credentials(), { token: 'token-1' }, 'a reconnect uses the token');
  assert.equal(JSON.stringify({ ...window.sessionStorage, ...window.localStorage }).includes('right'), false);
});

test('rooms, members and visitors are shown, and names are never treated as HTML', () => {
  currentSocket().receive('admin:state', state);
  assert.match(element('adminRooms').textContent, /dungeon.*Severus/s);
  assert.match(element('adminRooms').textContent, /<img src=x>/);
  assert.equal(element('adminRooms').querySelector('img'), null);
  assert.match(element('adminVisitors').textContent, /Chrome on Windows/);
  assert.match(element('adminActivity').textContent, /Draco entered "dungeon"/);
});

test('an unchanged state keeps the buttons, a changed one keeps the keyboard focus', () => {
  const button = buttonByText('Apparate inside');
  button.focus();
  currentSocket().receive('admin:state', state);
  assert.equal(buttonByText('Apparate inside'), button);
  currentSocket().receive('admin:state', { ...state, rooms: [{ ...state.rooms[0], chatMessages: 3 }] });
  assert.notEqual(buttonByText('Apparate inside'), button);
  assert.equal(window.document.activeElement.textContent, 'Apparate inside');
});

test('entering a room hands the PIN over through the tab storage, not through the address', async () => {
  buttonByText('Apparate inside').click();
  const request = currentSocket().sent.pop();
  assert.equal(request.eventName, 'admin:enter-room');
  request.callback(null, { success: true, roomId: 'dungeon', mediaMode: 'webrtc', accessPin: 'pin12345' });
  await settle();
  assert.equal(window.sessionStorage.getItem('lancam_last_pin'), 'pin12345');
  const url = new URL(openedUrls.pop(), window.location.href);
  assert.equal(url.pathname, '/viewer');
  assert.equal(url.searchParams.get('room'), 'dungeon');
  assert.equal(url.searchParams.get('autostart'), '1');
  assert.equal(url.href.includes('pin12345'), false);
});

test('killing a room and kicking ask first', () => {
  const socket = currentSocket();
  socket.sent = [];
  buttonByText('Avada Kedavra').click();
  assert.deepEqual(socket.sent, []);
  element('btnAdminCancel').click();
  element('btnAdminConfirm').click();
  assert.deepEqual(socket.sent, [], 'a cancelled question does nothing');

  buttonByText('Avada Kedavra').click();
  element('btnAdminConfirm').click();
  assert.deepEqual(socket.sent.map(({ eventName, payload }) => [eventName, payload]), [['admin:close-room', { roomId: 'dungeon' }]]);

  Array.from(element('adminRooms').querySelectorAll('button')).find((button) => button.dataset.key === 'kick-v1').click();
  element('btnAdminConfirm').click();
  assert.deepEqual(socket.sent[1].payload, { socketId: 'v1' });
});

test('video calls are shown, joined with their key, and ended or emptied only after a question', async () => {
  const socket = currentSocket();
  socket.sent = [];
  const calls = element('adminCalls');
  assert.match(calls.textContent, /family-abc.*<b>Asha<\/b>.*back camera, sound off.*10\.0\.0\.4/s);
  assert.equal(calls.querySelector('b'), null);

  buttonByText('Join call').click();
  const request = socket.sent.pop();
  assert.deepEqual([request.eventName, request.payload], ['admin:enter-call', { callId: 'family-abc' }]);
  request.callback(null, { success: true, callId: 'family-abc', key: 'key-1' });
  await settle();
  assert.equal(openedUrls.pop(), '/call?call=family-abc#key=key-1');

  Array.from(calls.querySelectorAll('button')).find((button) => button.dataset.key === 'kick-caller-c1').click();
  assert.deepEqual(socket.sent, []);
  element('btnAdminConfirm').click();
  Array.from(calls.querySelectorAll('button')).find((button) => button.dataset.key === 'end-call-family-abc').click();
  element('btnAdminConfirm').click();
  assert.deepEqual(socket.sent.map(({ eventName, payload }) => [eventName, payload]), [['admin:kick-caller', { socketId: 'c1' }], ['admin:end-call', { callId: 'family-abc' }]]);
});

test('a program that keeps trying is shown and can be let in', () => {
  currentSocket().sent = [];
  assert.equal(element('adminKeptOutCard').hidden, false);
  assert.match(element('adminKeptOut').textContent, /Background screen.*12 attempts/);
  buttonByText('Let in').click();
  assert.deepEqual(currentSocket().sent.map(({ eventName, payload }) => [eventName, payload]), [['admin:let-in', { id: 7 }]]);
});

test('an expired session returns to the gate and forgets the token', () => {
  currentSocket().receive('admin:session-expired');
  assert.equal(element('adminDashboard').hidden, true);
  assert.equal(window.sessionStorage.getItem('lancam_super_admin_token'), null);
});

test('devices and durations are described in words', () => {
  assert.equal(describeDevice(''), 'Native helper or script');
  assert.equal(describeDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Version/18 Safari/604'), 'Safari on iOS');
  assert.equal(formatDuration(30000), 'under a minute');
  assert.equal(formatDuration(3_900_000), '1 h 5 min');
});
