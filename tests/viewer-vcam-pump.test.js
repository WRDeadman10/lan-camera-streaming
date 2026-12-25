/**
 * @file viewer-vcam-pump.test.js
 * Runs the real viewer page script under jsdom: what "Set as Webcam" hands to the frame worker and shows to the user.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.resolve(__dirname, '../src/public/viewer.html'), 'utf8');
const { window } = new JSDOM(html, { url: 'http://localhost:3000/viewer?room=vcam-room&pin=joined123', pretendToBeVisual: true });

const workers = [];

class FakeWorker {
  constructor(url) {
    this.url = String(url);
    this.messages = [];
    this.terminated = false;
    workers.push(this);
  }

  postMessage(message) {
    this.messages.push(message);
  }

  terminate() {
    this.terminated = true;
  }

  tell(data) {
    this.onmessage({ data });
  }
}

function installGlobal(name, value) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

const mediaPrototype = window.HTMLMediaElement.prototype;
Object.defineProperty(mediaPrototype, 'readyState', { value: 4 });
Object.defineProperty(mediaPrototype, 'paused', { value: false });
Object.defineProperty(mediaPrototype, 'ended', { value: false });
mediaPrototype.play = async () => {};
mediaPrototype.pause = () => {};
mediaPrototype.load = () => {};
window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage: () => {}, clearRect: () => {} });

const fakeSocket = { connected: false, on: () => fakeSocket, once: () => fakeSocket, off: () => fakeSocket, emit: () => fakeSocket, timeout: () => fakeSocket, connect: () => {}, disconnect: () => {} };
installGlobal('window', window);
installGlobal('document', window.document);
installGlobal('navigator', window.navigator);
installGlobal('localStorage', window.localStorage);
installGlobal('sessionStorage', window.sessionStorage);
installGlobal('io', () => fakeSocket);
installGlobal('Worker', FakeWorker);
installGlobal('createImageBitmap', async (source) => ({ source }));
// The page's own intervals run for as long as the page is open and would keep this process alive.
const startInterval = globalThis.setInterval;
installGlobal('setInterval', (...args) => startInterval(...args).unref());
installGlobal('fetch', async () => ({ ok: true, status: 200, json: async () => ({ iceServers: [] }) }));

await import('../src/public/js/viewer.js');

test.after(() => window.close());

const element = (id) => window.document.getElementById(id);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const vcamWorkers = () => workers.filter((worker) => worker.url === '/js/vcam-worker.js');

test('the webcam upload runs in a worker, with the PIN this page joined with, and tells the user its real frame rate', async () => {
  element('accessPin').value = 'half-typed';
  element('btnSetWebcam').click();
  await settle();
  const [worker] = vcamWorkers();
  const [start] = worker.messages;
  assert.equal(start.type, 'start');
  assert.equal(start.raw, true, 'the server is on this PC');
  const url = new URL(start.url);
  assert.equal(url.searchParams.get('pin'), 'joined123', 'keys typed into the PIN field are not sent as guesses');
  assert.equal(url.searchParams.get('room'), 'vcam-room');

  worker.tell({ type: 'need-picture' });
  await settle();
  assert.equal(worker.messages.at(-1).bitmap.source, element('remoteVideo'));

  worker.tell({ type: 'stats', fps: 24, width: 1280, height: 720 });
  assert.match(element('vcamStatusText').textContent, /24 FPS/);
  assert.notEqual(element('vcamStatusText').style.display, 'none');
});

test('pressing the button again replaces the worker, and a refusal stops it with an explanation', async () => {
  element('btnSetWebcam').click();
  await settle();
  const [first, second] = vcamWorkers();
  assert.equal(first.terminated, true);
  second.tell({ type: 'rejected', status: 401 });
  assert.equal(second.terminated, true);
  assert.match(element('vcamStatusText').textContent, /stopped/);
});
