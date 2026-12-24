/**
 * @file access-pin-guard.test.js
 * The access PIN must not be guessable without limit over HTTP, RTSP or control:enable, and an outdated PIN that some
 * device keeps retrying must not lock anybody out.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { io as Client } from 'socket.io-client';
import { AccessPinGuard } from '../src/server/access-pin-guard.js';
import { loadConfig } from '../src/server/config.js';
import { Logger } from '../src/server/logger.js';
import { MjpegStreamer } from '../src/server/mjpeg-streamer.js';
import { createServer } from '../src/server/server.js';
import { setupSignaling } from '../src/server/signaling.js';

const AccessPin = 'guarded123';
const Guesser = { 'x-forwarded-for': '198.51.100.7' };
const SomebodyElse = { 'x-forwarded-for': '198.51.100.8' };

function createClock() {
  const clock = { time: 1000000 };
  clock.now = () => clock.time;
  return clock;
}

function guess(guard, address, count, prefix = 'wrong') {
  for (let i = 0; i < count; i += 1) {
    assert.deepEqual(guard.verify(address, `${prefix}-${i}`, AccessPin), { ok: false, retryAfterSeconds: 0 });
  }
}

async function withApp(run) {
  const config = loadConfig({ PORT: '3062', ACCESS_PIN: AccessPin, ENABLE_MDNS: 'false', ENABLE_RTSP: 'false', ENABLE_VCAM_SHM_BRIDGE: 'false', TRUST_PROXY: 'true' });
  config.controlAuthFilePath = path.join(os.tmpdir(), `test-pin-guard-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  config.mjpegStreamer = new MjpegStreamer();
  const logger = new Logger('error');
  const { httpServer } = createServer(config, logger);
  const signaling = setupSignaling(httpServer, config, logger);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  try {
    await run({ config, port, baseUrl: `http://127.0.0.1:${port}` });
  } finally {
    signaling.io.close();
    signaling.controlBridge.disconnect();
    httpServer.closeAllConnections();
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

/** Sends raw text and resolves with the first answer. */
function exchange(port, text) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    socket.once('data', (chunk) => {
      socket.destroy();
      resolve(chunk.toString('utf8'));
    });
    socket.on('error', reject);
  });
}

const describeRequest = (pin) => `DESCRIBE rtsp://127.0.0.1/live/some-room${pin ? `?pin=${pin}` : ''} RTSP/1.0\r\nCSeq: 7\r\n\r\n`;

test('five different wrong PINs lock the address out, also for the right PIN, and the lockout ends', () => {
  const clock = createClock();
  const guard = new AccessPinGuard(null, clock.now);
  guess(guard, '198.51.100.7', 5);
  assert.deepEqual(guard.verify('198.51.100.7', AccessPin, AccessPin), { ok: false, retryAfterSeconds: 30 });
  assert.equal(guard.verify('198.51.100.8', AccessPin, AccessPin).ok, true, 'another address is not affected');
  clock.time += 30000;
  assert.equal(guard.verify('198.51.100.7', AccessPin, AccessPin).ok, true);
});

test('retrying one outdated PIN and asking without a PIN never lock anybody out', () => {
  const guard = new AccessPinGuard();
  for (let i = 0; i < 200; i += 1) {
    guard.verify('198.51.100.7', 'outdated-pin', AccessPin);
    guard.verify('198.51.100.7', undefined, AccessPin);
    guard.verify('198.51.100.7', '', AccessPin);
    guard.verify('198.51.100.7', ['a', String(i)], AccessPin);
  }
  assert.equal(guard.verify('198.51.100.7', AccessPin, AccessPin).ok, true);
});

test('typos spread over time are forgotten, and right PINs from the same address do not reset a guesser', () => {
  const clock = createClock();
  const guard = new AccessPinGuard(null, clock.now);
  guess(guard, '198.51.100.7', 4);
  clock.time += 60000;
  guess(guard, '198.51.100.7', 4, 'later');
  assert.equal(guard.verify('198.51.100.7', AccessPin, AccessPin).ok, true);
  guess(guard, '198.51.100.7', 1, 'fifth');
  assert.equal(guard.verify('198.51.100.7', 'sixth', AccessPin).retryAfterSeconds, 30);
});

test('IPv4 written as IPv6 is the same address, and an IPv6 client cannot rotate through its own network', () => {
  const guard = new AccessPinGuard();
  guess(guard, '::ffff:198.51.100.7', 5);
  assert.ok(guard.verify('198.51.100.7', AccessPin, AccessPin).retryAfterSeconds > 0);

  for (let i = 0; i < 5; i += 1) {
    guard.verify(`2001:db8:0:1::${i + 1}`, `wrong-${i}`, AccessPin);
  }
  assert.ok(guard.verify('2001:DB8:0:1:aaaa:bbbb:cccc:dddd', AccessPin, AccessPin).retryAfterSeconds > 0);
  assert.equal(guard.verify('2001:db8:0:2::1', AccessPin, AccessPin).ok, true, 'a different network is not affected');
  assert.equal(guard.verify('::1', AccessPin, AccessPin).ok, true);
});

test('addresses are not remembered forever', () => {
  const clock = createClock();
  const guard = new AccessPinGuard(null, clock.now);
  for (let i = 0; i < 100; i += 1) {
    guard.verify(`10.0.0.${i}`, 'wrong', AccessPin);
  }
  clock.time += 60000;
  guard.verify('10.0.1.1', 'wrong', AccessPin);
  assert.equal(guard.records.size, 1);
});

test('HTTP: guesses are counted across all PIN routes, then refused with 429 and Retry-After', async () => {
  await withApp(async ({ baseUrl }) => {
    const attempts = [
      ['/stream/some-room?pin=1111', {}],
      ['/snapshot/some-room?pin=2222', {}],
      ['/api/vcam/bridge-frame?room=some-room&pin=3333', { method: 'POST' }],
      ['/api/helper/input', { method: 'POST', headers: { 'X-Access-Pin': '4444' } }],
      ['/api/helper/screen/start', { method: 'POST', headers: { 'X-Access-Pin': '5555' } }]
    ];
    const request = (url, options = {}, client = Guesser) => fetch(`${baseUrl}${url}`, { ...options, headers: { ...options.headers, ...client } });
    for (const [url, options] of attempts) {
      assert.equal((await request(url, options)).status, 401, url);
    }

    const snapshot = await request(`/snapshot/some-room?pin=${AccessPin}`);
    assert.equal(snapshot.status, 429);
    assert.ok(Number(snapshot.headers.get('retry-after')) > 0);
    assert.match(await snapshot.text(), /Too many failed attempts/);

    const helper = await request('/api/helper/input', { method: 'POST', headers: { 'X-Access-Pin': AccessPin } });
    assert.equal(helper.status, 429);
    assert.equal((await helper.json()).success, false);

    const frame = await request(`/api/vcam/bridge-frame?room=some-room&pin=${AccessPin}`, { method: 'POST' });
    assert.equal(frame.status, 429);
    assert.equal(frame.headers.get('access-control-expose-headers'), 'Retry-After', 'the viewer page on another origin can read the wait');

    const other = await request(`/api/vcam/bridge-frame?room=some-room&pin=${AccessPin}`, { method: 'POST' }, SomebodyElse);
    assert.equal(other.status, 400, 'somebody else gets past the PIN check (and is told the frame is empty)');
  });
});

test('HTTP: a virtual camera retrying an outdated PIN does not lock out the PC it runs on', async () => {
  await withApp(async ({ baseUrl }) => {
    for (let i = 0; i < 12; i += 1) {
      assert.equal((await fetch(`${baseUrl}/stream/some-room?pin=outdated`, { headers: Guesser })).status, 401);
    }
    const frame = await fetch(`${baseUrl}/api/vcam/bridge-frame?room=some-room&pin=${AccessPin}`, { method: 'POST', headers: Guesser });
    assert.equal(frame.status, 400);
  });
});

test('HTTP: a wrong PIN is refused before the frame upload is read', async () => {
  await withApp(async ({ port }) => {
    const answer = await exchange(port, 'POST /api/vcam/bridge-frame?room=some-room&pin=wrong HTTP/1.1\r\nHost: 127.0.0.1\r\n' +
      'Content-Type: image/jpeg\r\nContent-Length: 16000000\r\n\r\n');
    assert.match(answer, /^HTTP\/1\.1 401/);
  });
});

test('RTSP: shares the limit with HTTP and answers 503 with Retry-After', async () => {
  await withApp(async ({ config }) => {
    const { rtspServer } = config;
    rtspServer.port = 0;
    rtspServer.host = '127.0.0.1';
    await rtspServer.start();
    const rtspPort = rtspServer.server.address().port;

    for (let i = 0; i < 8; i += 1) {
      assert.match(await exchange(rtspPort, describeRequest(null)), /^RTSP\/1\.0 401/, 'the first request of a player has no PIN');
    }
    for (let i = 0; i < 5; i += 1) {
      assert.match(await exchange(rtspPort, describeRequest(`wrong${i}`)), /^RTSP\/1\.0 401/);
    }
    const refused = await exchange(rtspPort, describeRequest(AccessPin));
    assert.match(refused, /^RTSP\/1\.0 503 Service Unavailable\r\nCSeq: 7\r\nRetry-After: \d+\r\n/);
    assert.ok(config.accessPinGuard.verify('127.0.0.1', AccessPin, AccessPin).retryAfterSeconds > 0, 'HTTP refuses this address too');
  });
});

test('control:enable from outside a room cannot be used to try PINs without limit', async () => {
  await withApp(async ({ baseUrl }) => {
    const client = Client(baseUrl, { forceNew: true, transports: ['websocket'], extraHeaders: Guesser });
    try {
      await new Promise((resolve) => client.on('connect', resolve));
      const enable = (pin) => client.emitWithAck('control:enable', { roomId: 'empty-room', enabled: true, pin });
      for (let i = 0; i < 5; i += 1) {
        assert.match((await enable(`wrong-${i}`)).error, /Unauthorized/);
      }
      const refused = await enable(AccessPin);
      assert.equal(refused.success, false);
      assert.match(refused.error, /Too many failed attempts/);
    } finally {
      client.close();
    }
  });
});
