/**
 * @file clipboard-relay.test.js
 * Clipboard sync relay (docs/architecture.md section 26, ADR-054): wire-message validation, the per-socket flood limiter
 * and the clipboard:sync Socket.IO event against a real server and real socket.io clients.
 *
 * Nothing here touches the real clipboard or any helper: the server is in-process on an ephemeral port with every
 * optional listener (mDNS, RTSP, virtual-camera bridge, control bridge) switched off.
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
import * as relay from '../src/server/clipboard-relay.js';

const { validateClipboardMessage, ClipboardRateLimiter } = relay;

const AccessPin = 'testpin123';
const ChunkBytes = 32768; // the contract value, deliberately not imported from the module under test
const MiB = 1024 * 1024;

// ---------------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------------

async function startApp(logger = new Logger('error')) {
  const config = loadConfig({
    PORT: '18061',
    ACCESS_PIN: AccessPin,
    ENABLE_MDNS: 'false',
    ENABLE_RTSP: 'false',
    ENABLE_VCAM_SHM_BRIDGE: 'false',
    ENABLE_CONTROL_BRIDGE: 'false',
    CONTROL_HELPER_PORT: '18999'
  });
  config.controlAuthFilePath = path.join(os.tmpdir(), `test-clipboard-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const { httpServer } = createServer(config, logger);
  const signaling = setupSignaling(httpServer, config, logger);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  return { config, httpServer, signaling, port, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopApp(app, clients = []) {
  for (const client of clients) {
    client.close();
  }
  app.signaling.io.close();
  app.signaling.controlBridge.disconnect();
  await new Promise((resolve) => app.httpServer.close(resolve));
}

function connect(baseUrl, options = {}) {
  const client = Client(baseUrl, { forceNew: true, transports: ['websocket'], ...options });
  return new Promise((resolve) => client.on('connect', () => resolve(client)));
}

const emitAck = (client, event, payload) => new Promise((resolve) => client.emit(event, payload, resolve));

const settle = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await settle(10);
  }
  return predicate();
}

/** Collects every payload of an event; the returned array grows as events arrive. */
function record(client, eventName) {
  const events = [];
  client.on(eventName, (payload) => events.push(payload));
  return events;
}

/**
 * Lets everything the given clients already emitted reach the server (one acknowledged round trip each, which Socket.IO
 * orders after their earlier events) and any resulting delivery reach the other clients.
 */
async function quiesce(...clients) {
  for (const client of clients) {
    // This handler takes the acknowledgement as its first argument, which makes it a payload-free ping.
    await new Promise((resolve) => client.emit('control:password:has', resolve));
  }
  await settle(80);
}

const nextEvent = (client, eventName) => new Promise((resolve) => client.once(eventName, resolve));

/** The next clipboard:sync event a client receives. */
const nextClipboardEvent = (client) => nextEvent(client, 'clipboard:sync');

function fnv1a64Hex(bytes) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

function patternBytes(length, seed = 7) {
  const bytes = Buffer.alloc(length);
  let state = seed;
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    bytes[i] = (state >> 16) & 0xff;
  }
  return bytes;
}

const mimeOf = (kind) => (kind === 'text' ? 'text/plain' : 'image/png');

/** Splits a payload into the wire messages of docs/architecture.md 26.1. */
function chunkPayload(id, kind, bytes) {
  const total = Math.ceil(bytes.length / ChunkBytes);
  const messages = [];
  for (let index = 0; index < total; index += 1) {
    messages.push({
      type: 'clipboard',
      id,
      kind,
      mime: mimeOf(kind),
      index,
      total,
      size: bytes.length,
      data: bytes.subarray(index * ChunkBytes, (index + 1) * ChunkBytes).toString('base64')
    });
  }
  return messages;
}

function reassemble(messages) {
  const ordered = [...messages].sort((a, b) => a.index - b.index);
  return Buffer.concat(ordered.map((message) => Buffer.from(message.data, 'base64')));
}

const b64 = (byteCount, fill = 0x61) => Buffer.alloc(byteCount, fill).toString('base64');

/** A valid one-chunk text message ("abc"); overrides replace fields. */
function validMessage(overrides = {}) {
  return {
    type: 'clipboard',
    id: 'k3f9a2',
    kind: 'text',
    mime: 'text/plain',
    index: 0,
    total: 1,
    size: 3,
    data: 'YWJj',
    ...overrides
  };
}

/** Same, with the given fields removed. */
function messageWithout(...fields) {
  const message = validMessage();
  for (const field of fields) {
    delete message[field];
  }
  return message;
}

/** Sender and one viewer in a room, remote control enabled and the lease held by that viewer. */
async function createControlledRoom(app, roomId) {
  const sender = await connect(app.baseUrl);
  const viewer = await connect(app.baseUrl);
  assert.equal((await emitAck(sender, 'room:join', { roomId, role: 'sender', pin: AccessPin })).success, true);
  assert.equal((await emitAck(viewer, 'room:join', { roomId, role: 'viewer', pin: AccessPin })).success, true);
  const enabled = await emitAck(sender, 'control:enable', { roomId, enabled: true });
  assert.equal(enabled.success, true);
  const lease = await emitAck(viewer, 'control:request-lease', { roomId, credential: enabled.sessionPin });
  assert.equal(lease.success, true);
  return { roomId, sender, viewer, sessionPin: enabled.sessionPin, controllerToken: lease.controllerToken };
}

async function joinAsViewer(app, roomId) {
  const viewer = await connect(app.baseUrl);
  assert.equal((await emitAck(viewer, 'room:join', { roomId, role: 'viewer', pin: AccessPin })).success, true);
  return viewer;
}

function createRecordingLogger() {
  const lines = [];
  const logAt = (level) => (message, meta) => {
    lines.push(`[${level}] ${message}${meta === undefined ? '' : ` ${JSON.stringify(meta)}`}`);
  };
  return { lines, debug: logAt('debug'), info: logAt('info'), warn: logAt('warn'), error: logAt('error') };
}

// ---------------------------------------------------------------------------------------------------------------------
// Shared constants and hash vectors
// ---------------------------------------------------------------------------------------------------------------------

test('shared constants match the contract (architecture.md 26.1)', () => {
  assert.equal(relay.ClipboardChunkBytes, 32768);
  assert.equal(relay.ClipboardMaxTextBytes, 1048576);
  assert.equal(relay.ClipboardMaxImageBytes, 8388608);
  assert.equal(relay.ClipboardMaxTotalChunks, 256);
  assert.equal(relay.ClipboardTransferIdleMs, 15000);
  assert.equal(relay.ClipboardMaxDataChars, 43692);
  assert.equal(relay.ClipboardMaxDataChars, 4 * Math.ceil(relay.ClipboardChunkBytes / 3), 'a full chunk is 43692 base64 characters');
  assert.equal(relay.ClipboardTransferIdPattern.source, '^[A-Za-z0-9_-]{1,32}$');
  assert.equal(relay.ClipboardMessageType, 'clipboard');
  assert.equal(relay.ClipboardSubscribeType, 'clipboard_subscribe');
  assert.deepEqual({ ...relay.ClipboardKinds.text }, { mime: 'text/plain', maxBytes: 1048576 });
  assert.deepEqual({ ...relay.ClipboardKinds.image }, { mime: 'image/png', maxBytes: 8388608 });
  assert.deepEqual(Object.keys(relay.ClipboardKinds), ['text', 'image']);
  assert.equal(Object.isFrozen(relay.ClipboardKinds), true);
});

test('FNV-1a 64 known answers (the test helper used to check relayed payloads)', () => {
  assert.equal(fnv1a64Hex(Buffer.from('')), 'cbf29ce484222325');
  assert.equal(fnv1a64Hex(Buffer.from('a')), 'af63dc4c8601ec8c');
  assert.equal(fnv1a64Hex(Buffer.from('foobar')), '85944171f73967e8');
});

// ---------------------------------------------------------------------------------------------------------------------
// validateClipboardMessage
// ---------------------------------------------------------------------------------------------------------------------

test('validator accepts valid text and image messages and returns a copy with exactly the known fields', () => {
  const accepted = [
    ['one-chunk text', validMessage()],
    ['smallest payload (1 byte)', validMessage({ size: 1, data: 'QQ==' })],
    ['a full chunk is exactly one chunk', validMessage({ size: ChunkBytes, data: b64(ChunkBytes) })],
    ['one byte more needs a second chunk (first)', validMessage({ size: ChunkBytes + 1, total: 2, index: 0, data: b64(ChunkBytes) })],
    ['one byte more needs a second chunk (last)', validMessage({ size: ChunkBytes + 1, total: 2, index: 1, data: 'YQ==' })],
    ['multi-chunk text, first of 3', validMessage({ size: 70211, total: 3, index: 0, data: b64(ChunkBytes) })],
    ['multi-chunk text, middle of 3', validMessage({ size: 70211, total: 3, index: 1, data: b64(ChunkBytes) })],
    ['multi-chunk text, last of 3 holds the remainder', validMessage({ size: 70211, total: 3, index: 2, data: b64(4675) })],
    ['text at the 1 MiB limit, last of 32', validMessage({ size: 1048576, total: 32, index: 31, data: b64(ChunkBytes) })],
    ['image, one chunk', validMessage({ kind: 'image', mime: 'image/png', size: 4000, data: b64(4000) })],
    ['image, last of 6', validMessage({ kind: 'image', mime: 'image/png', size: 5 * ChunkBytes + 100, total: 6, index: 5, data: b64(100) })],
    ['image above the text limit is fine', validMessage({ kind: 'image', mime: 'image/png', size: 1048577, total: 33, index: 32, data: 'QQ==' })],
    ['image at the 8 MiB limit, last of 256', validMessage({ kind: 'image', mime: 'image/png', size: 8388608, total: 256, index: 255, data: b64(ChunkBytes) })],
    ['id of 1 character', validMessage({ id: 'a' })],
    ['id of 32 characters', validMessage({ id: 'a'.repeat(32) })],
    ['id with underscore, dash and digits', validMessage({ id: 'A_b-9' })]
  ];
  for (const [label, message] of accepted) {
    const reasons = [];
    const sanitized = validateClipboardMessage(message, (reason) => reasons.push(reason));
    assert.notEqual(sanitized, null, `must accept: ${label} (${reasons[0] || 'no reason'})`);
    assert.deepEqual(reasons, [], `no rejection callback for: ${label}`);
    assert.deepEqual(sanitized, message, `unchanged content: ${label}`);
    assert.deepEqual(Object.keys(sanitized), ['type', 'id', 'kind', 'mime', 'index', 'total', 'size', 'data']);
  }
});

test('validator strips unknown fields and never hands back the input object', () => {
  const input = JSON.parse(
    '{"type":"clipboard","id":"strip1","kind":"text","mime":"text/plain","index":0,"total":1,"size":3,"data":"YWJj",' +
    '"extra":"x","controllerId":"forged","__proto__":{"polluted":true},"constructor":"c","nested":{"a":1}}'
  );
  assert.equal(Object.hasOwn(input, '__proto__'), true, 'the fixture really has an own "__proto__" key');

  const sanitized = validateClipboardMessage(input);
  assert.deepEqual(sanitized, validMessage({ id: 'strip1' }));
  assert.deepEqual(Object.keys(sanitized), ['type', 'id', 'kind', 'mime', 'index', 'total', 'size', 'data']);
  assert.equal(Object.hasOwn(sanitized, '__proto__'), false);
  assert.equal(sanitized.polluted, undefined);
  assert.equal({}.polluted, undefined, 'no prototype pollution');
  assert.notEqual(sanitized, input);

  input.data = 'Zm9v';
  input.index = 9;
  assert.equal(sanitized.data, 'YWJj', 'later changes to the input do not leak into the copy');
  assert.equal(sanitized.index, 0);
});

const RejectionCases = [
  // envelope and type
  ['null', null, /not an object/],
  ['undefined', undefined, /not an object/],
  ['a string', 'clipboard', /not an object/],
  ['a number', 42, /not an object/],
  ['a boolean', true, /not an object/],
  ['an array', [], /not an object/],
  ['an array holding a valid message', [validMessage()], /not an object/],
  ['a function', () => validMessage(), /not an object/],
  ['an empty object', {}, /message type/],
  ['a Buffer', Buffer.from('clipboard'), /message type/],
  ['subscription message', { type: 'clipboard_subscribe', enabled: true }, /message type/],
  ['type in other case', validMessage({ type: 'Clipboard' }), /message type/],
  ['type with trailing space', validMessage({ type: 'clipboard ' }), /message type/],
  ['empty type', validMessage({ type: '' }), /message type/],
  ['missing type', messageWithout('type'), /message type/],
  ['numeric type', validMessage({ type: 5 }), /message type/],
  ['array type', validMessage({ type: ['clipboard'] }), /message type/],

  // transfer id
  ['missing id', messageWithout('id'), /transfer id/],
  ['null id', validMessage({ id: null }), /transfer id/],
  ['empty id', validMessage({ id: '' }), /transfer id/],
  ['33 character id', validMessage({ id: 'a'.repeat(33) }), /transfer id/],
  ['id with a space', validMessage({ id: 'has space' }), /transfer id/],
  ['id with a dot', validMessage({ id: 'dot.dot' }), /transfer id/],
  ['id with a slash', validMessage({ id: 'slash/slash' }), /transfer id/],
  ['id with a path traversal', validMessage({ id: '../x' }), /transfer id/],
  ['id with non-ASCII letters', validMessage({ id: 'ünï' }), /transfer id/],
  ['id with an embedded newline', validMessage({ id: 'new\nline' }), /transfer id/],
  ['id with a trailing newline', validMessage({ id: 'trailing\n' }), /transfer id/],
  ['numeric id', validMessage({ id: 12345 }), /transfer id/],
  ['array id that coerces to a valid string', validMessage({ id: ['abc'] }), /transfer id/],
  ['object id that coerces to a valid string', validMessage({ id: { toString: () => 'abc' } }), /transfer id/],
  ['boolean id', validMessage({ id: true }), /transfer id/],

  // kind and mime
  ['missing kind', messageWithout('kind'), /kind is not/],
  ['null kind', validMessage({ kind: null }), /kind is not/],
  ['unknown kind', validMessage({ kind: 'file' }), /kind is not/],
  ['kind in other case', validMessage({ kind: 'TEXT' }), /kind is not/],
  ['kind with trailing space', validMessage({ kind: 'text ' }), /kind is not/],
  ['kind __proto__', validMessage({ kind: '__proto__' }), /kind is not/],
  ['kind constructor', validMessage({ kind: 'constructor' }), /kind is not/],
  ['kind constructor without a mime (undefined === Object.mime must not pass)', { ...messageWithout('mime'), kind: 'constructor' }, /kind is not/],
  ['kind __proto__ without a mime', { ...messageWithout('mime'), kind: '__proto__' }, /kind is not/],
  ['kind toString', validMessage({ kind: 'toString' }), /kind is not/],
  ['kind hasOwnProperty', validMessage({ kind: 'hasOwnProperty' }), /kind is not/],
  ['array kind', validMessage({ kind: ['text'] }), /kind is not/],
  ['numeric kind', validMessage({ kind: 5 }), /kind is not/],
  ['text with image mime', validMessage({ mime: 'image/png' }), /mime/],
  ['image with text mime', validMessage({ kind: 'image', mime: 'text/plain', data: 'YWJj' }), /mime/],
  ['image with jpeg mime', validMessage({ kind: 'image', mime: 'image/jpeg' }), /mime/],
  ['text with html mime', validMessage({ mime: 'text/html' }), /mime/],
  ['text mime with a charset suffix', validMessage({ mime: 'text/plain; charset=utf-8' }), /mime/],
  ['mime in other case', validMessage({ mime: 'TEXT/PLAIN' }), /mime/],
  ['missing mime', messageWithout('mime'), /mime/],
  ['array mime', validMessage({ mime: ['text/plain'] }), /mime/],

  // total
  ['total 0', validMessage({ total: 0 }), /total is not/],
  ['negative total', validMessage({ total: -1 }), /total is not/],
  ['total 257', validMessage({ total: 257 }), /total is not/],
  ['image total 257 for 8 MiB + 1', validMessage({ kind: 'image', mime: 'image/png', size: 8388609, total: 257, index: 0 }), /total is not/],
  ['fractional total', validMessage({ total: 1.5 }), /total is not/],
  ['string total', validMessage({ total: '1' }), /total is not/],
  ['null total', validMessage({ total: null }), /total is not/],
  ['NaN total', validMessage({ total: Number.NaN }), /total is not/],
  ['infinite total', validMessage({ total: Number.POSITIVE_INFINITY }), /total is not/],
  ['missing total', messageWithout('total'), /total is not/],

  // size
  ['size 0', validMessage({ size: 0 }), /size is not/],
  ['negative size', validMessage({ size: -1 }), /size is not/],
  ['fractional size', validMessage({ size: 2.5 }), /size is not/],
  ['string size', validMessage({ size: '3' }), /size is not/],
  ['NaN size', validMessage({ size: Number.NaN }), /size is not/],
  ['infinite size', validMessage({ size: Number.POSITIVE_INFINITY }), /size is not/],
  ['null size', validMessage({ size: null }), /size is not/],
  ['missing size', messageWithout('size'), /size is not/],
  ['text one byte over 1 MiB', validMessage({ size: 1048577, total: 33, index: 32, data: 'QQ==' }), /size is not/],
  ['image one byte over 8 MiB', validMessage({ kind: 'image', mime: 'image/png', size: 8388609, total: 256, index: 0, data: b64(ChunkBytes) }), /size is not/],

  // index
  ['negative index', validMessage({ index: -1 }), /index/],
  ['index equal to total', validMessage({ index: 1 }), /index/],
  ['index far beyond total', validMessage({ size: 70211, total: 3, index: 5, data: b64(ChunkBytes) }), /index/],
  ['fractional index', validMessage({ index: 0.5 }), /index/],
  ['string index', validMessage({ index: '0' }), /index/],
  ['null index', validMessage({ index: null }), /index/],
  ['NaN index', validMessage({ index: Number.NaN }), /index/],
  ['infinite index', validMessage({ index: Number.POSITIVE_INFINITY }), /index/],
  ['missing index', messageWithout('index'), /index/],

  // size consistent with total
  ['70211 bytes cannot fit 2 chunks', validMessage({ size: 70211, total: 2, index: 0, data: b64(ChunkBytes) }), /chunk count/],
  ['70211 bytes need 3 chunks, not 4', validMessage({ size: 70211, total: 4, index: 0, data: b64(ChunkBytes) }), /chunk count/],
  ['32768 bytes fit one chunk, not 2', validMessage({ size: ChunkBytes, total: 2, index: 0, data: b64(ChunkBytes) }), /chunk count/],
  ['32769 bytes do not fit 1 chunk', validMessage({ size: ChunkBytes + 1, total: 1, index: 0, data: b64(ChunkBytes) }), /chunk count/],
  ['65536 bytes fit 2 chunks, not 3', validMessage({ size: 2 * ChunkBytes, total: 3, index: 0, data: b64(ChunkBytes) }), /chunk count/],

  // data
  ['missing data', messageWithout('data'), /data is not a string/],
  ['null data', validMessage({ data: null }), /data is not a string/],
  ['numeric data', validMessage({ data: 123 }), /data is not a string/],
  ['array data', validMessage({ data: ['YWJj'] }), /data is not a string/],
  ['object data', validMessage({ data: { length: 4 } }), /data is not a string/],
  ['43693 characters of data', validMessage({ size: 70211, total: 3, index: 0, data: 'A'.repeat(43693) }), /data is not a string/],
  ['one megabyte of data', validMessage({ size: 70211, total: 3, index: 0, data: 'A'.repeat(1000000) }), /data is not a string/],
  ['five megabytes of data', validMessage({ data: 'A'.repeat(5000000) }), /data is not a string/],
  ['empty data', validMessage({ data: '' }), /decodes to 0 bytes/],
  ['invalid character in data', validMessage({ data: 'YW!j' }), /base64/],
  ['space inside data', validMessage({ data: 'YW Jj' }), /base64/],
  ['newline inside data', validMessage({ data: 'YW\nj' }), /base64/],
  ['trailing newline after valid base64', validMessage({ data: 'YWJj\n' }), /base64/],
  ['leading space before valid base64', validMessage({ data: ' YWJj' }), /base64/],
  ['URL-safe alphabet dash', validMessage({ data: 'YW-j' }), /base64/],
  ['URL-safe alphabet underscore', validMessage({ data: 'YW_j' }), /base64/],
  ['data URL prefix', validMessage({ data: 'data:text/plain;base64,YWJj' }), /base64/],
  ['non-ASCII character in data', validMessage({ data: 'YWJ✓' }), /base64/],
  ['missing padding', validMessage({ size: 2, data: 'YWI' }), /base64/],
  ['half padding', validMessage({ size: 1, data: 'YQ=' }), /base64/],
  ['three padding characters', validMessage({ size: 1, data: 'Y===' }), /base64/],
  ['only padding', validMessage({ data: '====' }), /base64/],
  ['padding in the middle', validMessage({ data: 'YW==Yj==' }), /base64/],
  ['padding at the start', validMessage({ data: '=YWJ' }), /base64/],
  ['valid base64 of a different length (1 byte for size 3)', validMessage({ data: 'YQ==' }), /decodes to 1 bytes, expected 3/],
  ['valid base64 of a different length (4 bytes for size 3)', validMessage({ data: 'YWJjZA==' }), /decodes to 4 bytes, expected 3/],

  // chunk sizes
  ['non-final chunk one byte short', validMessage({ size: 70211, total: 3, index: 0, data: b64(ChunkBytes - 1) }), /decodes to 32767 bytes, expected 32768/],
  ['non-final chunk (middle) one byte short', validMessage({ size: 70211, total: 3, index: 1, data: b64(ChunkBytes - 1) }), /decodes to 32767 bytes, expected 32768/],
  ['non-final chunk that is only the remainder', validMessage({ size: 70211, total: 3, index: 0, data: b64(4675) }), /decodes to 4675 bytes, expected 32768/],
  ['non-final chunk of one byte', validMessage({ size: ChunkBytes + 1, total: 2, index: 0, data: 'QQ==' }), /decodes to 1 bytes, expected 32768/],
  ['last chunk full instead of the remainder', validMessage({ size: 70211, total: 3, index: 2, data: b64(ChunkBytes) }), /decodes to 32768 bytes, expected 4675/],
  ['last chunk one byte short', validMessage({ size: 70211, total: 3, index: 2, data: b64(4674) }), /decodes to 4674 bytes, expected 4675/],
  ['last chunk one byte long', validMessage({ size: 70211, total: 3, index: 2, data: b64(4676) }), /decodes to 4676 bytes, expected 4675/],
  ['last chunk empty', validMessage({ size: 70211, total: 3, index: 2, data: '' }), /decodes to 0 bytes, expected 4675/],
  ['last of two with the wrong remainder', validMessage({ size: 40000, total: 2, index: 1, data: b64(7231) }), /decodes to 7231 bytes, expected 7232/]
];

test('validator rejects every malformed message, each for its own reason', () => {
  for (const [label, message, expectedReason] of RejectionCases) {
    const reasons = [];
    const result = validateClipboardMessage(message, (reason) => reasons.push(reason));
    assert.equal(result, null, `must reject: ${label}`);
    assert.equal(reasons.length, 1, `exactly one rejection reason for: ${label}`);
    assert.match(reasons[0], expectedReason, `reason for: ${label}`);
    assert.equal(validateClipboardMessage(message), null, `works without a callback: ${label}`);
  }
});

test('validator reasons never contain the payload', () => {
  const secret = 'TOPSECRETCLIPBOARDDATA';
  const secretBase64 = Buffer.from(`${secret}${secret}${secret}`).toString('base64');
  const hostile = [
    validMessage({ data: secretBase64 }), // valid base64, wrong length
    validMessage({ data: `${secretBase64}!` }), // invalid base64
    validMessage({ id: `${secret}/..`, data: secretBase64 }),
    validMessage({ kind: secret, data: secretBase64 }),
    validMessage({ mime: secret, data: secretBase64 })
  ];
  for (const message of hostile) {
    const reasons = [];
    assert.equal(validateClipboardMessage(message, (reason) => reasons.push(reason)), null);
    assert.equal(reasons.length, 1);
    assert.equal(reasons[0].includes(secret), false, reasons[0]);
    assert.equal(reasons[0].includes(secretBase64.slice(0, 16)), false, reasons[0]);
  }
});

test('validator copes with hostile objects without throwing', () => {
  const hostile = [
    Object.create(null),
    new Proxy({}, {}),
    { get type() { return 'clipboard'; }, id: 'a', kind: 'text', mime: 'text/plain', index: 0, total: 1, size: 3, data: 'YWJj' },
    Object.assign(Object.create({ type: 'clipboard' }), { id: 'a' })
  ];
  for (const message of hostile) {
    assert.doesNotThrow(() => validateClipboardMessage(message));
  }
  const withGetter = validateClipboardMessage(hostile[2]);
  assert.deepEqual(withGetter, validMessage({ id: 'a' }), 'a plain data getter is read once and copied');
});

// ---------------------------------------------------------------------------------------------------------------------
// ClipboardRateLimiter
// ---------------------------------------------------------------------------------------------------------------------

test('limiter allows 400 messages per 10 s, refuses the 401st and recovers when the window slides', () => {
  let nowMs = 0;
  const limiter = new ClipboardRateLimiter({ now: () => nowMs });

  for (let i = 0; i < 400; i += 1) {
    assert.equal(limiter.consume('socket-a', 100).allowed, true, `message ${i + 1}`);
  }
  assert.deepEqual({ ...limiter.consume('socket-a', 100) }, { allowed: false, reason: 'messages', firstRejection: true });
  assert.deepEqual({ ...limiter.consume('socket-a', 100) }, { allowed: false, reason: 'messages', firstRejection: false }, 'only the first refusal of a burst is flagged');

  nowMs = 9999;
  assert.equal(limiter.consume('socket-a', 100).allowed, false, 'still inside the 10 s window');
  nowMs = 10000;
  assert.equal(limiter.consume('socket-a', 100).allowed, true, 'the first message is exactly 10 s old and has left the window');

  // 399 more fit now; the next refusal is a new burst and is flagged again.
  for (let i = 0; i < 399; i += 1) {
    assert.equal(limiter.consume('socket-a', 100).allowed, true);
  }
  assert.equal(limiter.consume('socket-a', 100).firstRejection, true);
});

test('limiter window slides message by message, not in fixed blocks', () => {
  let nowMs = 0;
  const limiter = new ClipboardRateLimiter({ now: () => nowMs });

  const sendBurst = (count) => {
    let accepted = 0;
    for (let i = 0; i < count; i += 1) {
      if (limiter.consume('socket-a', 10).allowed) {
        accepted += 1;
      }
    }
    return accepted;
  };

  assert.equal(sendBurst(200), 200); // t = 0
  nowMs = 5000;
  assert.equal(sendBurst(200), 200); // t = 5000, window holds 400
  nowMs = 9999;
  assert.equal(sendBurst(1), 0);
  nowMs = 10000; // the 200 messages from t = 0 are 10 s old
  assert.equal(sendBurst(300), 200, 'exactly the freed slots');
  nowMs = 14999;
  assert.equal(sendBurst(1), 0);
  nowMs = 15000; // the t = 5000 messages leave
  assert.equal(sendBurst(300), 200);
});

test('limiter allows 48 MiB of base64 data per 60 s and slides', () => {
  let nowMs = 0;
  const limiter = new ClipboardRateLimiter({ now: () => nowMs });

  assert.equal(limiter.consume('socket-a', 30 * MiB).allowed, true);
  nowMs = 30000;
  assert.equal(limiter.consume('socket-a', 18 * MiB).allowed, true, '48 MiB in total is exactly the budget');
  assert.deepEqual({ ...limiter.consume('socket-a', 1) }, { allowed: false, reason: 'bytes', firstRejection: true });

  nowMs = 59999;
  assert.equal(limiter.consume('socket-a', 1).allowed, false, 'the 30 MiB are still 59.999 s old');
  nowMs = 60000;
  assert.equal(limiter.consume('socket-a', 30 * MiB).allowed, true, 'the 30 MiB left the window; 18 MiB remain');
  assert.equal(limiter.consume('socket-a', 1).allowed, false);

  nowMs = 90000; // the 18 MiB from t = 30 s leave
  assert.equal(limiter.consume('socket-a', 18 * MiB).allowed, true);
});

test('limiter: a refused message does not use up budget, and one message above the whole budget is never accepted', () => {
  let nowMs = 0;
  const limiter = new ClipboardRateLimiter({ now: () => nowMs });

  assert.equal(limiter.consume('socket-a', 40 * MiB).allowed, true);
  assert.equal(limiter.consume('socket-a', 9 * MiB).allowed, false, '49 MiB would exceed 48 MiB');
  nowMs = 1;
  assert.equal(limiter.consume('socket-a', 8 * MiB).allowed, true, 'the refused 9 MiB were not recorded');

  assert.equal(limiter.consume('socket-b', 48 * MiB + 1).allowed, false);
  assert.equal(limiter.consume('socket-b', 48 * MiB).allowed, true);
});

test('limiter: the message limit is reported before the byte limit', () => {
  const limiter = new ClipboardRateLimiter({ now: () => 0, maxMessages: 1, maxBytes: 10 });
  assert.equal(limiter.consume('socket-a', 5).allowed, true);
  assert.equal(limiter.consume('socket-a', 50).reason, 'messages');
});

test('limiter keeps sockets apart and forget() clears one socket', () => {
  const limiter = new ClipboardRateLimiter({ now: () => 0 });
  for (let i = 0; i < 400; i += 1) {
    limiter.consume('socket-a', 1);
  }
  assert.equal(limiter.consume('socket-a', 1).allowed, false);
  assert.equal(limiter.consume('socket-b', 1).allowed, true, 'another socket has its own budget');

  limiter.forget('socket-a');
  assert.equal(limiter.entries.has('socket-a'), false);
  assert.equal(limiter.entries.has('socket-b'), true);
  assert.equal(limiter.consume('socket-a', 1).allowed, true, 'a forgotten socket starts over');
  assert.doesNotThrow(() => limiter.forget('never-seen'));

  limiter.forget('socket-a');
  limiter.forget('socket-b');
  assert.equal(limiter.entries.size, 0);
});

test('limiter drops expired records so memory stays bounded', () => {
  let nowMs = 0;
  const limiter = new ClipboardRateLimiter({ now: () => nowMs });
  for (let i = 0; i < 300; i += 1) {
    limiter.consume('socket-a', 5);
  }
  assert.equal(limiter.entries.get('socket-a').times.length, 300);

  nowMs = 60000;
  limiter.consume('socket-a', 5);
  assert.deepEqual(limiter.entries.get('socket-a').times, [60000]);
  assert.deepEqual(limiter.entries.get('socket-a').sizes, [5]);
});

test('limiter honours custom limits and keeps records for the longer of the two windows', () => {
  let nowMs = 0;
  // Messages are limited over 5 s, bytes over only 1 s: records must outlive the short bytes window.
  const limiter = new ClipboardRateLimiter({ now: () => nowMs, maxMessages: 2, messagesWindowMs: 5000, maxBytes: 100, bytesWindowMs: 1000 });

  assert.equal(limiter.consume('socket-a', 60).allowed, true);
  assert.equal(limiter.consume('socket-a', 40).allowed, true);
  assert.equal(limiter.consume('socket-a', 1).reason, 'messages');

  nowMs = 2000; // bytes window has passed, message window has not
  assert.equal(limiter.consume('socket-a', 1).reason, 'messages', 'the records survived past the bytes window');
  nowMs = 5000;
  assert.equal(limiter.consume('socket-a', 100).allowed, true);
  assert.equal(limiter.consume('socket-a', 1).allowed, false, 'second message in the window and 101 bytes');
});

test('limiter treats unusable sizes as zero bytes but still counts the message', () => {
  const limiter = new ClipboardRateLimiter({ now: () => 0, maxMessages: 4, maxBytes: 10 });
  assert.equal(limiter.consume('socket-a', Number.NaN).allowed, true);
  assert.equal(limiter.consume('socket-a', -5).allowed, true);
  assert.equal(limiter.consume('socket-a', undefined).allowed, true);
  assert.equal(limiter.consume('socket-a', 10).allowed, true, 'the unusable sizes used no bytes');
  assert.equal(limiter.consume('socket-a', 0).reason, 'messages');
});

test('limiter works with its default monotonic clock', () => {
  const limiter = new ClipboardRateLimiter();
  assert.equal(limiter.consume('socket-a', 10).allowed, true);
  assert.equal(limiter.consume('socket-a', 10).allowed, true);
  assert.equal(limiter.entries.get('socket-a').times.length, 2);
});

// ---------------------------------------------------------------------------------------------------------------------
// clipboard:sync relay
// ---------------------------------------------------------------------------------------------------------------------

test('viewer -> sender: a 3-chunk text transfer arrives in order, unchanged, with the controller id', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-v2s');
  try {
    const bytes = Buffer.from('é'.repeat(35105), 'utf8'); // 70210 bytes of UTF-8 text
    const messages = chunkPayload('v2s001', 'text', bytes);
    assert.equal(messages.length, 3);
    assert.equal(messages[2].data.length < messages[0].data.length, true, 'the last chunk is the short remainder');

    const received = record(room.sender, 'clipboard:sync');
    for (const msg of messages) {
      room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg });
    }
    assert.equal(await waitFor(() => received.length === 3), true, 'three chunks relayed');

    assert.deepEqual(received.map((event) => event.msg), messages, 'order and content preserved');
    assert.deepEqual(received.map((event) => event.controllerId), [room.viewer.id, room.viewer.id, room.viewer.id]);
    for (const event of received) {
      assert.deepEqual(Object.keys(event), ['msg', 'controllerId']);
    }
    const reassembled = reassemble(received.map((event) => event.msg));
    assert.equal(reassembled.equals(bytes), true);
    assert.equal(fnv1a64Hex(reassembled), fnv1a64Hex(bytes));
    assert.equal(reassembled.toString('utf8'), 'é'.repeat(35105));
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('sender -> viewer: a 3-chunk image transfer reaches only the controller, without a controller id', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-s2v');
  try {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), patternBytes(2 * ChunkBytes + 1234)]);
    const messages = chunkPayload('s2v001', 'image', png);
    assert.equal(messages.length, 3);

    const received = record(room.viewer, 'clipboard:sync');
    const echoed = record(room.sender, 'clipboard:sync');
    for (const msg of messages) {
      room.sender.emit('clipboard:sync', { roomId: room.roomId, msg });
    }
    assert.equal(await waitFor(() => received.length === 3), true, 'three chunks relayed');

    assert.deepEqual(received.map((event) => event.msg), messages);
    for (const event of received) {
      assert.deepEqual(Object.keys(event), ['msg'], 'the sender -> controller event carries only msg');
    }
    const reassembled = reassemble(received.map((event) => event.msg));
    assert.equal(reassembled.equals(png), true);
    assert.equal(fnv1a64Hex(reassembled), fnv1a64Hex(png));
    await quiesce(room.sender);
    assert.equal(echoed.length, 0, 'nothing is echoed back to the sending side');
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('both directions work at the same time and keep their transfers apart', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-both');
  try {
    const toSender = chunkPayload('both-up', 'text', patternBytes(ChunkBytes + 50, 1));
    const toViewer = chunkPayload('both-dn', 'image', patternBytes(ChunkBytes + 70, 2));
    const atSender = record(room.sender, 'clipboard:sync');
    const atViewer = record(room.viewer, 'clipboard:sync');
    toSender.forEach((msg, i) => {
      room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg });
      room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: toViewer[i] });
    });
    assert.equal(await waitFor(() => atSender.length === 2 && atViewer.length === 2), true);
    assert.deepEqual(atSender.map((event) => event.msg.id), ['both-up', 'both-up']);
    assert.deepEqual(atViewer.map((event) => event.msg.id), ['both-dn', 'both-dn']);
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('the relay forwards only the known fields and drops forged ones', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-strip');
  try {
    const atSender = record(room.sender, 'clipboard:sync');
    const atViewer = record(room.viewer, 'clipboard:sync');
    room.viewer.emit('clipboard:sync', {
      roomId: room.roomId,
      msg: { ...validMessage({ id: 'strip-up' }), extra: 'x', controllerId: 'forged-controller', injected: true },
      controllerId: 'forged-envelope-controller'
    });
    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: { ...validMessage({ id: 'strip-dn' }), extra: 'y' }, controllerId: 'forged' });
    assert.equal(await waitFor(() => atSender.length === 1 && atViewer.length === 1), true);

    assert.deepEqual(atSender[0], { msg: validMessage({ id: 'strip-up' }), controllerId: room.viewer.id }, 'the server decides controllerId');
    assert.deepEqual(atViewer[0], { msg: validMessage({ id: 'strip-dn' }) });
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('malformed messages are not relayed (same connections, so the canary proves nothing slipped through)', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-malformed');
  try {
    const atSender = record(room.sender, 'clipboard:sync');
    const atViewer = record(room.viewer, 'clipboard:sync');
    const bad = [
      validMessage({ size: 70211, total: 3, index: 0, data: b64(ChunkBytes - 1) }), // non-final chunk of the wrong size
      validMessage({ data: 'not base64!' }),
      validMessage({ data: 'A'.repeat(100000) }), // far beyond 43692 characters, still below the socket's 1 MB cap
      validMessage({ mime: 'image/png' }), // wrong mime for the kind
      validMessage({ kind: 'file' }),
      validMessage({ size: 70211, total: 2, index: 0, data: b64(ChunkBytes) }), // size inconsistent with total
      validMessage({ id: 'bad id!' }),
      { type: 'clipboard_subscribe', enabled: true },
      { type: 'clipboard_subscribe', enabled: false },
      validMessage({ type: 'clipboard_ack' })
    ];
    for (const msg of bad) {
      room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg });
      room.sender.emit('clipboard:sync', { roomId: room.roomId, msg });
    }
    const upCanary = nextClipboardEvent(room.sender);
    const downCanary = nextClipboardEvent(room.viewer);
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'canary-up' }) });
    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'canary-dn' }) });
    assert.equal((await upCanary).msg.id, 'canary-up');
    assert.equal((await downCanary).msg.id, 'canary-dn');

    assert.deepEqual(atSender.map((event) => event.msg.id), ['canary-up'], 'the canary is the only message the sender got');
    assert.deepEqual(atViewer.map((event) => event.msg.id), ['canary-dn'], 'the canary is the only message the controller got');
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('clipboard_subscribe is never relayed, in either direction', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-subscribe');
  try {
    const atSender = record(room.sender, 'clipboard:sync');
    const atViewer = record(room.viewer, 'clipboard:sync');
    for (const enabled of [true, false]) {
      room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: { type: 'clipboard_subscribe', enabled } });
      room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: { type: 'clipboard_subscribe', enabled } });
    }
    await quiesce(room.viewer, room.sender);
    assert.deepEqual(atSender, []);
    assert.deepEqual(atViewer, []);
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('garbage payloads are ignored and the relay keeps working afterwards', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-garbage');
  try {
    const atSender = record(room.sender, 'clipboard:sync');
    const atViewer = record(room.viewer, 'clipboard:sync');
    const garbage = [
      undefined, null, 'clipboard', 42, true, [], {}, { roomId: room.roomId }, { msg: validMessage() },
      { roomId: room.roomId, msg: null }, { roomId: room.roomId, msg: 'x' }, { roomId: room.roomId, msg: 7 },
      { roomId: room.roomId, msg: [] }, { roomId: room.roomId, msg: [validMessage()] }, { roomId: room.roomId, msg: {} },
      { roomId: room.roomId, msg: Buffer.from('clipboard') }, { roomId: 5, msg: validMessage() }, { roomId: null, msg: validMessage() },
      { roomId: [room.roomId], msg: validMessage() }, { roomId: { toString: () => room.roomId }, msg: validMessage() },
      { roomId: room.roomId, msg: { ...validMessage(), data: { toString: () => 'YWJj' } } }
    ];
    for (const payload of garbage) {
      room.viewer.emit('clipboard:sync', payload);
      room.sender.emit('clipboard:sync', payload);
    }
    room.viewer.emit('clipboard:sync'); // no argument at all
    room.sender.emit('clipboard:sync');

    const upCanary = nextClipboardEvent(room.sender);
    const downCanary = nextClipboardEvent(room.viewer);
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'canary-up' }) });
    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'canary-dn' }) });
    await upCanary;
    await downCanary;

    assert.deepEqual(atSender.map((event) => event.msg.id), ['canary-up']);
    assert.deepEqual(atViewer.map((event) => event.msg.id), ['canary-dn']);
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('a viewer without the control lease is rejected, even when it sends a perfectly valid message', async () => {
  const app = await startApp();
  const sender = await connect(app.baseUrl);
  const viewer = await connect(app.baseUrl);
  try {
    await emitAck(sender, 'room:join', { roomId: 'relay-nolease', role: 'sender', pin: AccessPin });
    await emitAck(viewer, 'room:join', { roomId: 'relay-nolease', role: 'viewer', pin: AccessPin });
    const atSender = record(sender, 'clipboard:sync');

    // Control is not even enabled yet.
    viewer.emit('clipboard:sync', { roomId: 'relay-nolease', msg: validMessage({ id: 'early1' }) });
    await quiesce(viewer);
    assert.deepEqual(atSender, []);

    // Control enabled, but nobody holds the lease.
    const enabled = await emitAck(sender, 'control:enable', { roomId: 'relay-nolease', enabled: true });
    viewer.emit('clipboard:sync', { roomId: 'relay-nolease', msg: validMessage({ id: 'early2' }) });
    await quiesce(viewer);
    assert.deepEqual(atSender, []);

    // A wrong PIN does not make it a controller either.
    const badLease = await emitAck(viewer, 'control:request-lease', { roomId: 'relay-nolease', credential: '000000' });
    assert.equal(badLease.success, false);
    viewer.emit('clipboard:sync', { roomId: 'relay-nolease', msg: validMessage({ id: 'early3' }) });
    await quiesce(viewer);
    assert.deepEqual(atSender, []);

    // Once it holds the lease the very same message goes through.
    assert.equal((await emitAck(viewer, 'control:request-lease', { roomId: 'relay-nolease', credential: enabled.sessionPin })).success, true);
    viewer.emit('clipboard:sync', { roomId: 'relay-nolease', msg: validMessage({ id: 'later1' }) });
    assert.equal(await waitFor(() => atSender.length === 1), true);
    assert.equal(atSender[0].msg.id, 'later1');
  } finally {
    await stopApp(app, [sender, viewer]);
  }
});

test('a second viewer cannot send, and never receives anything, in either direction', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-second');
  const second = await joinAsViewer(app, room.roomId);
  try {
    const atSender = record(room.sender, 'clipboard:sync');
    const atController = record(room.viewer, 'clipboard:sync');
    const atSecond = record(second, 'clipboard:sync');

    // The second viewer tries to inject content into the host.
    second.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'intruder' }) });
    await quiesce(second);
    assert.deepEqual(atSender, [], 'a viewer that is not the controller cannot reach the host');

    // Legitimate traffic in both directions is point to point.
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'from-ctrl' }) });
    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'from-host' }) });
    assert.equal(await waitFor(() => atSender.length === 1 && atController.length === 1), true);
    await quiesce(room.viewer, room.sender);

    assert.equal(atSender[0].msg.id, 'from-ctrl');
    assert.equal(atController[0].msg.id, 'from-host');
    assert.deepEqual(atSecond, [], 'the second viewer receives nothing');
  } finally {
    await stopApp(app, [room.sender, room.viewer, second]);
  }
});

test('a sender message without an active controller is dropped', async () => {
  const app = await startApp();
  const sender = await connect(app.baseUrl);
  const viewer = await connect(app.baseUrl);
  try {
    await emitAck(sender, 'room:join', { roomId: 'relay-nocontroller', role: 'sender', pin: AccessPin });
    await emitAck(viewer, 'room:join', { roomId: 'relay-nocontroller', role: 'viewer', pin: AccessPin });
    const atViewer = record(viewer, 'clipboard:sync');

    sender.emit('clipboard:sync', { roomId: 'relay-nocontroller', msg: validMessage({ id: 'host1' }) });
    await quiesce(sender);
    assert.deepEqual(atViewer, [], 'control is not enabled');

    await emitAck(sender, 'control:enable', { roomId: 'relay-nocontroller', enabled: true });
    sender.emit('clipboard:sync', { roomId: 'relay-nocontroller', msg: validMessage({ id: 'host2' }) });
    await quiesce(sender);
    assert.deepEqual(atViewer, [], 'control is enabled but nobody holds the lease');
  } finally {
    await stopApp(app, [sender, viewer]);
  }
});

test('a message addressed to the wrong room is dropped', async () => {
  const app = await startApp();
  const roomA = await createControlledRoom(app, 'relay-room-a');
  const roomB = await createControlledRoom(app, 'relay-room-b');
  try {
    const senderA = record(roomA.sender, 'clipboard:sync');
    const viewerA = record(roomA.viewer, 'clipboard:sync');
    const senderB = record(roomB.sender, 'clipboard:sync');
    const viewerB = record(roomB.viewer, 'clipboard:sync');

    // Room A's controller and sender address room B (where they are not members) and a room that does not exist.
    for (const target of [roomB.roomId, 'relay-room-nobody', 'x', '', 'relay-room-a ']) {
      roomA.viewer.emit('clipboard:sync', { roomId: target, msg: validMessage({ id: 'wrong-room' }) });
      roomA.sender.emit('clipboard:sync', { roomId: target, msg: validMessage({ id: 'wrong-room' }) });
    }
    await quiesce(roomA.viewer, roomA.sender);
    assert.deepEqual(senderA, []);
    assert.deepEqual(viewerA, []);
    assert.deepEqual(senderB, [], 'room B must not receive room A traffic');
    assert.deepEqual(viewerB, [], 'room B must not receive room A traffic');

    // Each room still works on its own and stays separate.
    roomA.viewer.emit('clipboard:sync', { roomId: roomA.roomId, msg: validMessage({ id: 'in-a' }) });
    roomB.viewer.emit('clipboard:sync', { roomId: roomB.roomId, msg: validMessage({ id: 'in-b' }) });
    assert.equal(await waitFor(() => senderA.length === 1 && senderB.length === 1), true);
    await quiesce(roomA.viewer, roomB.viewer);
    assert.equal(senderA[0].msg.id, 'in-a');
    assert.equal(senderB[0].msg.id, 'in-b');
    assert.deepEqual(viewerA, []);
    assert.deepEqual(viewerB, []);
  } finally {
    await stopApp(app, [roomA.sender, roomA.viewer, roomB.sender, roomB.viewer]);
  }
});

test('a socket outside the room is dropped and leaves no limiter state behind', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-outside');
  const otherRoom = await createControlledRoom(app, 'relay-elsewhere');
  const stranger = await connect(app.baseUrl); // connected, never joined a room
  try {
    const atSender = record(room.sender, 'clipboard:sync');
    const atController = record(room.viewer, 'clipboard:sync');

    for (const client of [stranger, otherRoom.viewer, otherRoom.sender]) {
      client.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'outsider' }) });
    }
    await quiesce(stranger, otherRoom.viewer, otherRoom.sender);
    assert.deepEqual(atSender, []);
    assert.deepEqual(atController, []);
    assert.equal(app.signaling.clipboardRateLimiter.entries.has(stranger.id), false, 'unauthorised sockets cost no memory');
    assert.equal(app.signaling.clipboardRateLimiter.entries.has(otherRoom.viewer.id), false);
    assert.equal(app.signaling.clipboardRateLimiter.entries.has(otherRoom.sender.id), false);

    // Leaving the room ends the right to relay (room:leave has no acknowledgement; quiesce waits for it to be processed).
    room.viewer.emit('room:leave');
    await quiesce(room.viewer);
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'after-leave' }) });
    await quiesce(room.viewer);
    assert.deepEqual(atSender, []);
  } finally {
    await stopApp(app, [room.sender, room.viewer, otherRoom.sender, otherRoom.viewer, stranger]);
  }
});

test('a revoked, released or disabled lease blocks clipboard traffic immediately, in both directions', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-revoked');
  try {
    const atSender = record(room.sender, 'clipboard:sync');
    const atViewer = record(room.viewer, 'clipboard:sync');
    const bothDirections = async (label) => {
      room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'up-blocked' }) });
      room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'down-blocked' }) });
      await quiesce(room.viewer, room.sender);
      assert.deepEqual(atSender, [], `viewer -> sender blocked: ${label}`);
      assert.deepEqual(atViewer, [], `sender -> viewer blocked: ${label}`);
    };
    const reacquire = async () => {
      const lease = await emitAck(room.viewer, 'control:request-lease', { roomId: room.roomId, credential: room.sessionPin });
      assert.equal(lease.success, true);
    };

    // Works before the revocation.
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'before' }) });
    assert.equal(await waitFor(() => atSender.length === 1), true);
    atSender.length = 0;

    // The host revokes the lease.
    assert.equal((await emitAck(room.sender, 'control:revoke', { roomId: room.roomId })).revoked, true);
    await bothDirections('revoked by the host');

    // The viewer takes the lease back, then releases it itself.
    await reacquire();
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'again' }) });
    assert.equal(await waitFor(() => atSender.length === 1), true, 'works again after re-acquiring');
    atSender.length = 0;
    assert.equal((await emitAck(room.viewer, 'control:release', { roomId: room.roomId })).success, true);
    await bothDirections('released by the viewer');

    // Remote control switched off by the host.
    await reacquire();
    assert.equal((await emitAck(room.sender, 'control:enable', { roomId: room.roomId, enabled: false })).success, true);
    await bothDirections('control disabled');
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('a controller that reconnects within the grace period receives clipboard content again on its new socket', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-regrace');
  let reconnected = null;
  try {
    room.viewer.close();
    assert.equal(await waitFor(() => app.signaling.remoteControlManager.getActiveController(room.roomId)?.inGrace === true), true);

    // During the grace period the controller has no live socket: the message is dropped and nothing breaks.
    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'in-grace' }) });
    await quiesce(room.sender);

    reconnected = await joinAsViewer(app, room.roomId);
    const atNewSocket = record(reconnected, 'clipboard:sync');
    const lease = await emitAck(reconnected, 'control:request-lease', {
      roomId: room.roomId, credential: room.sessionPin, controllerToken: room.controllerToken
    });
    assert.equal(lease.success, true);
    assert.equal(lease.reconnected, true);

    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'after-reconnect' }) });
    assert.equal(await waitFor(() => atNewSocket.length === 1), true);
    assert.equal(atNewSocket[0].msg.id, 'after-reconnect');
    assert.equal(atNewSocket.some((event) => event.msg.id === 'in-grace'), false, 'what was sent during the grace period is gone');

    const atSender = record(room.sender, 'clipboard:sync');
    reconnected.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'from-new' }) });
    assert.equal(await waitFor(() => atSender.length === 1), true);
    assert.equal(atSender[0].controllerId, reconnected.id);
  } finally {
    await stopApp(app, [room.sender, room.viewer, reconnected].filter(Boolean));
  }
});

test('only the room sender may relay towards the controller (studio room with two senders)', async () => {
  const app = await startApp();
  const first = await connect(app.baseUrl);
  const second = await connect(app.baseUrl);
  const viewer = await connect(app.baseUrl);
  const roomId = 'relay-studio';
  try {
    assert.equal((await emitAck(first, 'room:join', { roomId, role: 'studio-sender', pin: AccessPin })).success, true);
    assert.equal((await emitAck(second, 'room:join', { roomId, role: 'studio-sender', pin: AccessPin })).success, true);
    assert.equal((await emitAck(viewer, 'room:join', { roomId, role: 'viewer', pin: AccessPin })).success, true);
    assert.equal(app.signaling.roomManager.getRoom(roomId).senderSocketId, first.id, 'the first studio sender is the active one');
    const enabled = await emitAck(first, 'control:enable', { roomId, enabled: true });
    assert.equal((await emitAck(viewer, 'control:request-lease', { roomId, credential: enabled.sessionPin })).success, true);

    const atViewer = record(viewer, 'clipboard:sync');
    const atFirst = record(first, 'clipboard:sync');
    const atSecond = record(second, 'clipboard:sync');

    second.emit('clipboard:sync', { roomId, msg: validMessage({ id: 'not-active' }) });
    await quiesce(second);
    assert.deepEqual(atViewer, [], 'a sender that is not the room\'s active sender cannot reach the controller');

    first.emit('clipboard:sync', { roomId, msg: validMessage({ id: 'active' }) });
    viewer.emit('clipboard:sync', { roomId, msg: validMessage({ id: 'to-active' }) });
    assert.equal(await waitFor(() => atViewer.length === 1 && atFirst.length === 1), true);
    await quiesce(first, viewer);
    assert.equal(atViewer[0].msg.id, 'active');
    assert.equal(atFirst[0].msg.id, 'to-active');
    assert.deepEqual(atSecond, [], 'the other studio sender receives nothing');
  } finally {
    await stopApp(app, [first, second, viewer]);
  }
});

test('a stale lease that names a socket outside the room never receives clipboard content', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-stale');
  const outsider = await connect(app.baseUrl); // connected, but not a member of the room
  try {
    const atOutsider = record(outsider, 'clipboard:sync');
    const atController = record(room.viewer, 'clipboard:sync');

    // Corrupt the lease the way a bug elsewhere could: it now names a live socket that is not in the room.
    app.signaling.remoteControlManager.rooms.get(room.roomId).lease.controllerSocketId = outsider.id;
    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'stale1' }) });
    await quiesce(room.sender, outsider);
    assert.deepEqual(atOutsider, [], 'clipboard content must never leave the room');
    assert.deepEqual(atController, []);
  } finally {
    await stopApp(app, [room.sender, room.viewer, outsider]);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Rate limiting and backpressure on the live relay
// ---------------------------------------------------------------------------------------------------------------------

test('the live relay applies the message limit per socket (400 per 10 s) and recovers when the window slides', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-ratelimit');
  try {
    let nowMs = 1000;
    const limiter = app.signaling.clipboardRateLimiter;
    limiter.now = () => nowMs; // freeze the clock so a slow machine cannot slide the window mid-test

    const atSender = record(room.sender, 'clipboard:sync');
    const atViewer = record(room.viewer, 'clipboard:sync');
    // One message at a time: each is awaited, so the target never has a backlog and only the limiter can drop messages.
    for (let i = 0; i < 400; i += 1) {
      const arrived = nextClipboardEvent(room.sender);
      room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: `m${i}` }) });
      assert.equal((await arrived).msg.id, `m${i}`);
    }
    assert.equal(atSender.length, 400);

    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'over' }) });
    await quiesce(room.viewer);
    assert.equal(atSender.length, 400, 'the 401st message in the window is dropped');

    // The host's budget is separate from the controller's.
    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'host-ok' }) });
    assert.equal(await waitFor(() => atViewer.length === 1), true, 'the sender has its own budget');

    nowMs += 10000;
    const recovered = nextClipboardEvent(room.sender);
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'recovered' }) });
    assert.equal((await recovered).msg.id, 'recovered', 'delivered again once the window slid');
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('the live relay applies the byte limit to the base64 data of every message', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-bytelimit');
  try {
    const limiter = app.signaling.clipboardRateLimiter;
    limiter.now = () => 5000;
    limiter.maxBytes = 3 * 43692 + 10; // three full chunks fit, the fourth does not

    const atSender = record(room.sender, 'clipboard:sync');
    const messages = chunkPayload('bytes1', 'image', patternBytes(6 * ChunkBytes, 3));
    for (const msg of messages) {
      room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg });
    }
    assert.equal(await waitFor(() => atSender.length === 3), true);
    await quiesce(room.viewer);
    assert.deepEqual(atSender.map((event) => event.msg.index), [0, 1, 2], 'the fourth full-size chunk exceeded the byte budget');

    limiter.now = () => 5000 + 60000;
    const small = nextClipboardEvent(room.sender);
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'small1' }) });
    assert.equal((await small).msg.id, 'small1', 'budget returns after 60 s');
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('limiter state is dropped when a socket disconnects', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-forget');
  try {
    const limiter = app.signaling.clipboardRateLimiter;
    const atSender = record(room.sender, 'clipboard:sync');
    const atViewer = record(room.viewer, 'clipboard:sync');
    const viewerId = room.viewer.id;
    const senderId = room.sender.id;
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'one' }) });
    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'two' }) });
    assert.equal(await waitFor(() => atSender.length === 1 && atViewer.length === 1), true);
    assert.equal(limiter.entries.has(viewerId), true);
    assert.equal(limiter.entries.has(senderId), true);

    room.viewer.close();
    assert.equal(await waitFor(() => !limiter.entries.has(viewerId)), true, 'controller state is forgotten');
    assert.equal(limiter.entries.has(senderId), true, 'other sockets keep theirs');
    room.sender.close();
    assert.equal(await waitFor(() => limiter.entries.size === 0), true, 'sender state is forgotten');
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('a slow recipient is not buffered for: chunks are dropped while its write buffer is backed up, and so is the rest of that transfer', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-slow');
  try {
    const atViewer = record(room.viewer, 'clipboard:sync');
    await settle(100); // let the lease handshake traffic finish so the connection is idle

    // Back the controller's connection up the way a slow link does: transport busy, packets waiting in the write buffer.
    const engine = app.signaling.io.sockets.sockets.get(room.viewer.id).conn;
    const transfer = chunkPayload('slow-1', 'image', patternBytes(3 * ChunkBytes, 5));
    engine.transport.writable = false;
    try {
      for (let i = 0; i < 20; i += 1) {
        engine.writeBuffer.push({ type: 'noop', options: {} });
      }
      room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: transfer[0] });
      await quiesce(room.sender);
      assert.equal(engine.writeBuffer.length, 20, 'the server queued nothing more for the slow connection');
    } finally {
      engine.writeBuffer.length = 0;
      engine.transport.writable = true;
    }

    // The connection is healthy again, but the abandoned transfer stays abandoned (it could never complete).
    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: transfer[1] });
    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: transfer[2] });
    await quiesce(room.sender);
    assert.deepEqual(atViewer, [], 'no hole-ridden remainder of the abandoned transfer is delivered');

    // The next transfer (new id) is delivered normally.
    const fresh = chunkPayload('slow-2', 'image', patternBytes(2 * ChunkBytes, 6));
    for (const msg of fresh) {
      room.sender.emit('clipboard:sync', { roomId: room.roomId, msg });
    }
    assert.equal(await waitFor(() => atViewer.length === 2), true);
    assert.deepEqual(atViewer.map((event) => event.msg.id), ['slow-2', 'slow-2']);
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('a small backlog on the recipient does not drop anything', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-smallbacklog');
  try {
    const atSender = record(room.sender, 'clipboard:sync');
    await settle(100);

    const engine = app.signaling.io.sockets.sockets.get(room.sender.id).conn;
    engine.transport.writable = false;
    try {
      for (let i = 0; i < 5; i += 1) {
        engine.writeBuffer.push({ type: 'noop', options: {} });
      }
      room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'queued' }) });
      assert.equal(await waitFor(() => engine.writeBuffer.length === 6), true, 'the chunk was queued behind the 5 waiting packets');
    } finally {
      engine.transport.writable = true;
      engine.flush();
    }
    assert.equal(await waitFor(() => atSender.length === 1), true);
    assert.equal(atSender[0].msg.id, 'queued');
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Privacy and existing behaviour
// ---------------------------------------------------------------------------------------------------------------------

test('clipboard content is never logged, whatever happens to the message', async () => {
  const logger = createRecordingLogger();
  const app = await startApp(logger);
  const room = await createControlledRoom(app, 'relay-privacy');
  const second = await joinAsViewer(app, room.roomId);
  try {
    const secretText = 'TOPSECRET-PASSWORD-hunter2-TOPSECRET';
    const secretBytes = Buffer.from(secretText.repeat(2000), 'utf8'); // ~72 KB, 3 chunks
    const messages = chunkPayload('privacy1', 'text', secretBytes);
    const needles = [secretText, 'TOPSECRET', 'hunter2'];
    for (const message of messages) {
      needles.push(message.data.slice(0, 48), message.data.slice(300, 348), message.data.slice(-48));
    }
    const atSender = record(room.sender, 'clipboard:sync');
    const atViewer = record(room.viewer, 'clipboard:sync');

    // 1. Relayed in both directions.
    for (const msg of messages) {
      room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg });
      room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: { ...msg, id: 'privacy2' } });
    }
    assert.equal(await waitFor(() => atSender.length === 3 && atViewer.length === 3), true);

    // 2. Malformed, unauthorised, wrong room, subscription.
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: { ...messages[0], size: 5 } });
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: { ...messages[0], data: `${messages[0].data}!` } });
    room.viewer.emit('clipboard:sync', { roomId: 'relay-privacy-other', msg: messages[0] });
    second.emit('clipboard:sync', { roomId: room.roomId, msg: messages[0] });
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: { type: 'clipboard_subscribe', enabled: true, note: secretText } });
    room.viewer.emit('clipboard:sync', { roomId: secretText, msg: messages[0] });
    await quiesce(room.viewer, second); // the server must handle step 2 before the limiter is tightened below

    // 3. Rate limited.
    const limiter = app.signaling.clipboardRateLimiter;
    limiter.maxMessages = 0;
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: messages[0] });
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: messages[1] });
    await quiesce(room.viewer, second);
    limiter.maxMessages = 400;

    // 4. Dropped for a slow recipient.
    const engine = app.signaling.io.sockets.sockets.get(room.viewer.id).conn;
    engine.transport.writable = false;
    try {
      for (let i = 0; i < 20; i += 1) {
        engine.writeBuffer.push({ type: 'noop', options: {} });
      }
      room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: { ...messages[0], id: 'privacy3' } });
      await quiesce(room.sender);
    } finally {
      engine.writeBuffer.length = 0;
      engine.transport.writable = true;
    }

    // The logger must have seen the relay at all, otherwise the leak check below would pass vacuously.
    const relayLines = logger.lines.filter((line) => line.includes('Relaying clipboard transfer'));
    assert.equal(relayLines.length >= 2, true, 'relay activity is logged (kind, size, ids)');
    assert.equal(relayLines.some((line) => line.includes('privacy1') && line.includes('text') && line.includes(String(secretBytes.length))), true);
    for (const expected of ['malformed message', 'does not hold the control lease', 'not a member of the addressed room', 'rate limit', 'too slow']) {
      assert.equal(logger.lines.some((line) => line.includes(expected)), true, `every kind of refusal above was logged ("${expected}")`);
    }
    assert.equal(logger.lines.some((line) => line.startsWith('[debug] Dropped clipboard message')), true, 'refusals are logged at debug');

    for (const line of logger.lines) {
      for (const needle of needles) {
        assert.equal(line.includes(needle), false, `a log line leaked clipboard content: ${line.slice(0, 160)}`);
      }
    }
    assert.equal(logger.lines.every((line) => line.length < 400), true, 'no log line carries a payload-sized string');
  } finally {
    await stopApp(app, [room.sender, room.viewer, second]);
  }
});

test('a burst of rate-limited messages produces one warning, not one per message', async () => {
  const logger = createRecordingLogger();
  const app = await startApp(logger);
  const room = await createControlledRoom(app, 'relay-warnonce');
  try {
    const limiter = app.signaling.clipboardRateLimiter;
    limiter.now = () => 1;
    limiter.maxMessages = 1;
    const atSender = record(room.sender, 'clipboard:sync');
    for (let i = 0; i < 25; i += 1) {
      room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: `w${i}` }) });
    }
    await quiesce(room.viewer);
    assert.equal(atSender.length, 1);
    assert.equal(logger.lines.filter((line) => line.startsWith('[warn]') && line.includes('rate limit')).length, 1);
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});

test('control:input behaves as before, and clipboard traffic does not count as controller activity', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-inputs');
  const second = await joinAsViewer(app, room.roomId);
  try {
    const inputs = record(room.sender, 'control:input');
    const lease = app.signaling.remoteControlManager.rooms.get(room.roomId).lease;

    // The controller's input still reaches the sender with the same shape.
    room.viewer.emit('control:input', { roomId: room.roomId, event: { type: 'mouse_click', button: 'left' } });
    assert.equal(await waitFor(() => inputs.length === 1), true);
    assert.deepEqual(inputs[0], { event: { type: 'mouse_click', button: 'left' }, controllerId: room.viewer.id, injected: false });

    // Input from a viewer without the lease, host safety commands and over-long text are still refused.
    second.emit('control:input', { roomId: room.roomId, event: { type: 'mouse_click', button: 'left' } });
    room.viewer.emit('control:input', { roomId: room.roomId, event: { type: 'reset_emergency_stop' } });
    room.viewer.emit('control:input', { roomId: room.roomId, event: { type: 'text', text: 'x'.repeat(1001) } });
    room.viewer.emit('control:input', { roomId: room.roomId, event: { type: 'key_tap', key: 'a' } });
    await quiesce(second, room.viewer);
    assert.deepEqual(inputs.map((payload) => payload.event.type), ['mouse_click', 'key_tap']);

    // Clipboard messages (accepted or not) leave the lease activity time alone; real input still refreshes it.
    lease.lastActiveAt = 1;
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'quiet1' }) });
    room.sender.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'quiet2' }) });
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ kind: 'nope' }) });
    await quiesce(room.viewer, room.sender);
    assert.equal(lease.lastActiveAt, 1, 'clipboard traffic is not user input');

    room.viewer.emit('control:input', { roomId: room.roomId, event: { type: 'mouse_move', x: 0.5, y: 0.5 } });
    assert.equal(await waitFor(() => lease.lastActiveAt > 1), true, 'real input still refreshes the lease');
  } finally {
    await stopApp(app, [room.sender, room.viewer, second]);
  }
});

test('the setup handle exposes the limiter and the clipboard:sync event does not disturb other events', async () => {
  const app = await startApp();
  const room = await createControlledRoom(app, 'relay-others');
  try {
    assert.equal(app.signaling.clipboardRateLimiter instanceof ClipboardRateLimiter, true);
    for (const key of ['io', 'roomManager', 'remoteControlManager', 'controlBridge', 'roomChatHistories']) {
      assert.ok(app.signaling[key], `setupSignaling still returns ${key}`);
    }

    // Chat and room events still work on a socket that also relays clipboard content.
    const chat = nextEvent(room.sender, 'chat:message');
    room.viewer.emit('clipboard:sync', { roomId: room.roomId, msg: validMessage({ id: 'chat-ok' }) });
    const sent = await emitAck(room.viewer, 'chat:message', { text: 'hello' });
    assert.equal(sent.success, true);
    assert.equal((await chat).text, 'hello');
  } finally {
    await stopApp(app, [room.sender, room.viewer]);
  }
});
