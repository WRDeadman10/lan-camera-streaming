/**
 * @file viewer-vcam-pump.test.js
 * Runs the real viewer page script under jsdom: how the virtual camera upload reacts when the server refuses frames.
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

const uploads = [];
let nextStatus = 200;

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
window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage: () => {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }) });

const fakeSocket = { connected: false, on: () => fakeSocket, once: () => fakeSocket, off: () => fakeSocket, emit: () => fakeSocket, timeout: () => fakeSocket, connect: () => {}, disconnect: () => {} };
installGlobal('window', window);
installGlobal('document', window.document);
installGlobal('navigator', window.navigator);
installGlobal('localStorage', window.localStorage);
installGlobal('sessionStorage', window.sessionStorage);
installGlobal('io', () => fakeSocket);
// The page's own intervals run for as long as the page is open and would keep this process alive.
const startInterval = globalThis.setInterval;
installGlobal('setInterval', (...args) => startInterval(...args).unref());
installGlobal('fetch', async (url) => {
  if (!String(url).includes('/api/vcam/bridge-frame')) {
    return { ok: true, status: 200, json: async () => ({ iceServers: [] }) };
  }
  uploads.push(new URL(url));
  return { ok: nextStatus === 200, status: nextStatus, headers: new Headers({ 'Retry-After': '1' }) };
});

await import('../src/public/js/viewer.js');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const element = (id) => window.document.getElementById(id);

test('a lockout pauses the virtual camera and it continues by itself, a wrong PIN stops it', async () => {
  element('btnSetWebcam').click();
  element('accessPin').value = 'half-typed';
  await wait(300);
  assert.ok(uploads.length >= 2, 'frames are uploaded');
  assert.ok(uploads.every((url) => url.searchParams.get('pin') === 'joined123'), 'keys typed into the PIN field are not sent as guesses');

  nextStatus = 429;
  await wait(200);
  nextStatus = 200;
  const pausedAt = uploads.length;
  await wait(300);
  assert.equal(uploads.length, pausedAt, 'nothing is uploaded during the lockout');
  await wait(1000);
  assert.ok(uploads.length > pausedAt, 'the camera is back without a click');

  nextStatus = 401;
  await wait(500);
  const stoppedAt = uploads.length;
  await wait(200);
  assert.equal(uploads.length, stoppedAt);
});
