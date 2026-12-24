/**
 * @file clipboard-sync.test.js
 * Clipboard sync during remote control (ADR-054, architecture section 26): wire protocol, reassembly, capability
 * detection, local clipboard adapters, the viewer session, the paste gate and the transport helpers. Every browser API
 * is replaced by a fake (clock, document, clipboard, transport), so nothing here touches the real clipboard.
 */

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import {
  ClipboardAssembler,
  ClipboardBufferHighWaterBytes,
  ClipboardChunkBytes,
  ClipboardCopyTimeoutMs,
  ClipboardKind,
  ClipboardMaxBase64Chars,
  ClipboardMaxChunks,
  ClipboardMaxImageBytes,
  ClipboardMaxTextBytes,
  ClipboardMessageType,
  ClipboardPasteTimeoutMs,
  ClipboardRelay,
  ClipboardShortcut,
  ClipboardSubscribeType,
  ClipboardSyncSession,
  ClipboardTransferIdPattern,
  ClipboardTransferIdleMs,
  PasteGate,
  base64DecodedLength,
  base64ToBytes,
  buildClipboardMessage,
  bytesToBase64,
  classifyClipboardShortcut,
  createClipboardEnvironment,
  createClipboardTransport,
  createSubscribeMessage,
  createTransferId,
  describeAutoReadReason,
  detectBrowserFamily,
  detectClipboardCapabilities,
  fnv1a64Hex,
  planClipboardTransfer,
  readLocalClipboard,
  sanitizeClipboardMessage,
  splitIntoClipboardMessages,
  toUint8Array,
  writeLocalClipboard
} from '../src/public/js/clipboard-sync.js';

// ---------------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------------

const flush = () => new Promise((resolve) => setImmediate(resolve));
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const utf8 = (text) => encoder.encode(text);

const ChromeUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const EdgeUserAgent = `${ChromeUserAgent} Edg/126.0.0.0`;
const FirefoxUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0';
const SafariUserAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
const AndroidChromeUserAgent = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const IPhoneChromeUserAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.0.0 Mobile/15E148 Safari/604.1';

/** Deterministic pseudo-random bytes (a linear congruential generator keeps tests reproducible and fast). */
function createBytes(size, seed = 1) {
  const bytes = new Uint8Array(size);
  let state = (seed >>> 0) || 1;
  for (let index = 0; index < size; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytes;
}

function createPngLikeBytes(size, seed = 7) {
  const bytes = createBytes(size, seed);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return bytes;
}

function referenceFnv1a64(bytes) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

class FakeDomError extends Error {
  constructor(name, message = name) {
    super(message);
    this.name = name;
  }
}

/** A deterministic clock: timers fire only when the test advances time, microtasks are flushed between timers. */
function createClock(startMs = 1_000_000) {
  let nowMs = startMs;
  let nextHandle = 1;
  const timers = new Map();
  return {
    now: () => nowMs,
    setTimeout: (callback, delayMs) => {
      const handle = nextHandle++;
      timers.set(handle, { at: nowMs + delayMs, callback, interval: null });
      return handle;
    },
    clearTimeout: (handle) => {
      timers.delete(handle);
    },
    setInterval: (callback, delayMs) => {
      const handle = nextHandle++;
      timers.set(handle, { at: nowMs + delayMs, callback, interval: delayMs });
      return handle;
    },
    clearInterval: (handle) => {
      timers.delete(handle);
    },
    async advance(ms) {
      const target = nowMs + ms;
      for (;;) {
        await flush();
        let dueHandle = null;
        let dueAt = Infinity;
        for (const [handle, timer] of timers) {
          if (timer.at <= target && timer.at < dueAt) {
            dueAt = timer.at;
            dueHandle = handle;
          }
        }
        if (dueHandle === null) {
          break;
        }
        const timer = timers.get(dueHandle);
        nowMs = Math.max(nowMs, timer.at);
        if (timer.interval !== null) {
          timer.at += timer.interval;
        } else {
          timers.delete(dueHandle);
        }
        timer.callback();
      }
      nowMs = target;
      await flush();
    },
    pendingTimers: () => timers.size
  };
}

/** window + document with an event registry; focus and visibility are plain fields the test flips. */
function createFakeBrowser() {
  const registries = { window: new Map(), document: new Map() };
  const add = (registry) => (type, handler) => {
    if (!registry.has(type)) {
      registry.set(type, new Set());
    }
    registry.get(type).add(handler);
  };
  const remove = (registry) => (type, handler) => {
    if (registry.has(type)) {
      registry.get(type).delete(handler);
    }
  };
  const documentObject = {
    visibilityState: 'visible',
    focused: true,
    hasFocus() {
      return this.focused;
    },
    addEventListener: add(registries.document),
    removeEventListener: remove(registries.document)
  };
  const windowObject = {
    addEventListener: add(registries.window),
    removeEventListener: remove(registries.window)
  };
  return {
    windowObject,
    documentObject,
    fire(target, type, event = {}) {
      for (const handler of Array.from(registries[target].get(type) || [])) {
        handler({ type, ...event });
      }
    },
    listenerCount() {
      let count = 0;
      for (const registry of Object.values(registries)) {
        for (const handlers of registry.values()) {
          count += handlers.size;
        }
      }
      return count;
    }
  };
}

class FakeClipboardItem {
  constructor(data) {
    this.data = data;
    this.types = Object.keys(data);
  }
}

/** navigator.clipboard stand-in holding one text and/or one image; knobs inject errors and re-encoding like a real OS clipboard. */
function createFakeClipboard(initial = {}) {
  const state = {
    text: initial.text || '',
    image: initial.image || null,
    readError: null,
    writeError: null,
    readCalls: 0,
    readTextCalls: 0,
    textWrites: [],
    imageWrites: [],
    reencodeImage: initial.reencodeImage || null,
    normalizeText: initial.normalizeText || null,
    requireFocusFor: null
  };
  const checkRead = () => {
    if (state.readError) {
      throw state.readError;
    }
    if (state.requireFocusFor && !state.requireFocusFor.focused) {
      throw new FakeDomError('NotAllowedError', 'Document is not focused.');
    }
  };
  const clipboard = {
    state,
    async read() {
      state.readCalls += 1;
      checkRead();
      const types = {};
      if (state.text) {
        types['text/plain'] = new Blob([state.text], { type: 'text/plain' });
      }
      if (state.image) {
        types['image/png'] = new Blob([state.image], { type: 'image/png' });
      }
      if (Object.keys(types).length === 0) {
        return [];
      }
      return [{ types: Object.keys(types), getType: async (type) => types[type] }];
    },
    async readText() {
      state.readTextCalls += 1;
      checkRead();
      return state.text;
    },
    async writeText(value) {
      if (state.writeError) {
        throw state.writeError;
      }
      state.textWrites.push(value);
      state.text = state.normalizeText ? state.normalizeText(value) : value;
      state.image = null;
    },
    async write(items) {
      if (state.writeError) {
        throw state.writeError;
      }
      const blob = items[0].data['image/png'];
      const bytes = new Uint8Array(await blob.arrayBuffer());
      state.imageWrites.push(bytes);
      state.image = state.reencodeImage ? state.reencodeImage(bytes) : bytes;
      state.text = '';
    }
  };
  return clipboard;
}

function setLocalText(clipboard, text) {
  clipboard.state.text = text;
  clipboard.state.image = null;
}

function setLocalImage(clipboard, bytes) {
  clipboard.state.image = bytes;
  clipboard.state.text = '';
}

/** Everything a session needs, wired to fakes. Pass overrides to change the browser (user agent, secure context, ...). */
function createHarness(options = {}) {
  const clock = createClock();
  const browser = createFakeBrowser();
  const clipboard = options.clipboard === undefined ? createFakeClipboard(options.initialClipboard || {}) : options.clipboard;
  if (clipboard) {
    clipboard.state.requireFocusFor = options.requireFocus ? browser.documentObject : null;
  }
  const permissionQuery = options.permissionQuery || (async () => ({ state: options.permissionState || 'prompt' }));
  const environment = {
    windowObject: browser.windowObject,
    documentObject: options.documentObject || browser.documentObject,
    navigatorObject: {
      userAgent: options.userAgent || ChromeUserAgent,
      userAgentData: options.userAgentData,
      permissions: options.noPermissions ? undefined : { query: permissionQuery }
    },
    isSecureContext: options.secure !== false,
    matchMedia: options.touch ? () => ({ matches: true }) : () => ({ matches: false }),
    clipboard: clipboard || undefined,
    ClipboardItem: FakeClipboardItem,
    BlobCtor: Blob,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval
  };
  const sent = [];
  const gates = [];
  const sendMessage = (message) => {
    sent.push(message);
    if (!options.gated) {
      return true;
    }
    return new Promise((resolve) => {
      gates.push(() => resolve(true));
    });
  };
  const logs = [];
  const session = new ClipboardSyncSession({
    environment,
    sendMessage: options.sendMessage ? (message) => options.sendMessage(message, sent) : sendMessage,
    log: (message, level) => logs.push({ message, level })
  });
  return {
    clock,
    browser,
    clipboard,
    environment,
    session,
    sent,
    logs,
    releaseNext: () => {
      const release = gates.shift();
      if (release) {
        release();
      }
    },
    releaseAll: () => {
      while (gates.length > 0) {
        gates.shift()();
      }
    },
    pendingGates: () => gates.length,
    sentPayloads: () => groupTransfers(sent)
  };
}

/** Reassembles every complete transfer found in a message list (in order of completion). */
function groupTransfers(messages) {
  const assembler = new ClipboardAssembler({ now: () => 0 });
  const payloads = [];
  for (const message of messages) {
    const done = assembler.accept(message);
    if (done) {
      payloads.push(done);
    }
  }
  return payloads;
}

function textMessages(text, id) {
  return splitIntoClipboardMessages(ClipboardKind.Text, utf8(text), id ? { id } : {});
}

// ---------------------------------------------------------------------------------------------------------------------
// FNV-1a hash and base64
// ---------------------------------------------------------------------------------------------------------------------

describe('fnv1a64Hex', () => {
  test('matches the published FNV-1a 64 known answers', () => {
    assert.equal(fnv1a64Hex(utf8('')), 'cbf29ce484222325');
    assert.equal(fnv1a64Hex(utf8('a')), 'af63dc4c8601ec8c');
    assert.equal(fnv1a64Hex(utf8('foobar')), '85944171f73967e8');
  });

  test('is always 16 lowercase hex digits and agrees with a BigInt reference on binary data', () => {
    for (const size of [0, 1, 2, 3, 7, 8, 255, 256, 1000, 65537]) {
      const bytes = createBytes(size, size + 3);
      const hash = fnv1a64Hex(bytes);
      assert.match(hash, /^[0-9a-f]{16}$/);
      assert.equal(hash, referenceFnv1a64(bytes), `size ${size}`);
    }
    assert.equal(fnv1a64Hex(new Uint8Array(1_048_576).fill(255)), referenceFnv1a64(new Uint8Array(1_048_576).fill(255)));
  });

  test('hashes a view with an offset and accepts an ArrayBuffer', () => {
    const bytes = utf8('xxfoobarxx');
    assert.equal(fnv1a64Hex(bytes.subarray(2, 8)), '85944171f73967e8');
    assert.equal(fnv1a64Hex(utf8('foobar').buffer), '85944171f73967e8');
    assert.throws(() => fnv1a64Hex('foobar'), TypeError);
  });
});

describe('base64', () => {
  test('matches the RFC 4648 test vectors', () => {
    const vectors = [['', ''], ['f', 'Zg=='], ['fo', 'Zm8='], ['foo', 'Zm9v'], ['foob', 'Zm9vYg=='], ['fooba', 'Zm9vYmE='], ['foobar', 'Zm9vYmFy']];
    for (const [plain, encoded] of vectors) {
      assert.equal(bytesToBase64(utf8(plain)), encoded);
      assert.deepEqual(Array.from(base64ToBytes(encoded)), Array.from(utf8(plain)));
    }
  });

  test('round-trips every length around the block boundaries and agrees with Buffer', () => {
    for (let size = 0; size <= 70; size += 1) {
      const bytes = createBytes(size, size + 11);
      assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString('base64'));
      assert.deepEqual(Array.from(base64ToBytes(bytesToBase64(bytes))), Array.from(bytes));
    }
    for (const size of [24575, 24576, 24577, 32768, 32769, 65536, 100001]) {
      const bytes = createBytes(size, size);
      assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString('base64'), `size ${size}`);
      assert.equal(Buffer.compare(Buffer.from(base64ToBytes(bytesToBase64(bytes))), Buffer.from(bytes)), 0);
    }
  });

  test('handles 1 MiB and 8 MiB payloads without overflowing the stack', () => {
    for (const size of [1_048_576, 8_388_608]) {
      const bytes = createBytes(size, 99);
      const encoded = bytesToBase64(bytes);
      assert.equal(encoded.length, Math.ceil(size / 3) * 4);
      assert.equal(encoded, Buffer.from(bytes).toString('base64'));
      const decoded = base64ToBytes(encoded);
      assert.equal(Buffer.compare(Buffer.from(decoded), Buffer.from(bytes)), 0);
    }
  });

  test('base64DecodedLength accepts canonical padded base64 only', () => {
    assert.equal(base64DecodedLength(''), 0);
    assert.equal(base64DecodedLength('Zm9v'), 3);
    assert.equal(base64DecodedLength('Zm8='), 2);
    assert.equal(base64DecodedLength('Zg=='), 1);
    const rejected = ['Zg=', 'Zg', 'Zm9', 'Z===', '====', 'Zg==Zg==', 'Zm9v YmFy', 'Zm9v\nYmFy', 'Zm9*', 'Zm9v-_', '=Zm9', 'Zm=9', 'Zg==\n', null, undefined, 12, {}];
    for (const value of rejected) {
      assert.equal(base64DecodedLength(value), -1, `${JSON.stringify(value)} must be rejected`);
      assert.equal(base64ToBytes(value), null);
    }
  });

  test('toUint8Array accepts views, buffers and typed arrays from another realm', () => {
    assert.equal(toUint8Array(new Uint8Array(2)).length, 2);
    assert.equal(toUint8Array(new ArrayBuffer(3)).length, 3);
    assert.equal(toUint8Array(new DataView(new ArrayBuffer(4), 1, 2)).length, 2);
    assert.equal(toUint8Array(vm.runInNewContext('new Uint8Array([1, 2, 3])')).length, 3);
    assert.equal(toUint8Array(vm.runInNewContext('new ArrayBuffer(5)')).length, 5);
    assert.equal(toUint8Array('text'), null);
    assert.equal(toUint8Array(null), null);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Wire messages
// ---------------------------------------------------------------------------------------------------------------------

describe('transfer ids', () => {
  test('match the wire pattern and are unique', () => {
    const seen = new Set();
    for (let index = 0; index < 5000; index += 1) {
      const id = createTransferId();
      assert.match(id, ClipboardTransferIdPattern);
      assert.ok(id.length <= 32);
      seen.add(id);
    }
    assert.equal(seen.size, 5000);
  });

  test('stay unique and valid with a frozen clock and a constant random source', () => {
    const first = createTransferId({ now: () => 0, random: () => 0 });
    const second = createTransferId({ now: () => 0, random: () => 0 });
    assert.notEqual(first, second);
    assert.match(first, ClipboardTransferIdPattern);
    assert.match(createTransferId({ now: () => 1_800_000_000_000, random: () => 0.999999 }), ClipboardTransferIdPattern);
  });
});

describe('splitIntoClipboardMessages', () => {
  test('one small text becomes one message with exactly the wire fields', () => {
    const messages = splitIntoClipboardMessages(ClipboardKind.Text, utf8('hello'), { id: 'k3f9a2' });
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0], {
      type: 'clipboard',
      id: 'k3f9a2',
      kind: 'text',
      mime: 'text/plain',
      index: 0,
      total: 1,
      size: 5,
      data: 'aGVsbG8='
    });
  });

  test('round-trips text, multibyte unicode and every size around the chunk boundary', () => {
    const texts = ['x', 'hello world', 'zażółć gęślą jaźń', '日本語のテキスト', 'emoji 😀 and 👩‍👩‍👧‍👦 family', 'line1\r\nline2\nline3\ttab', 'a\u0000b'];
    for (const text of texts) {
      const payloads = groupTransfers(textMessages(text));
      assert.equal(payloads.length, 1);
      assert.equal(payloads[0].kind, 'text');
      assert.equal(payloads[0].mime, 'text/plain');
      assert.equal(decoder.decode(payloads[0].bytes), text);
    }
    for (const size of [1, 2, 32767, 32768, 32769, 65535, 65536, 65537, 98304, 100000]) {
      const bytes = createBytes(size, size);
      const messages = splitIntoClipboardMessages(ClipboardKind.Image, bytes);
      assert.equal(messages.length, Math.ceil(size / ClipboardChunkBytes), `size ${size}`);
      const payloads = groupTransfers(messages);
      assert.equal(payloads.length, 1, `size ${size}`);
      assert.equal(payloads[0].kind, 'image');
      assert.equal(payloads[0].mime, 'image/png');
      assert.equal(Buffer.compare(Buffer.from(payloads[0].bytes), Buffer.from(bytes)), 0, `size ${size}`);
    }
  });

  test('1 MiB text and 8 MiB image are the largest accepted payloads and round-trip bit-exactly', () => {
    const text = createBytes(ClipboardMaxTextBytes, 5);
    const textMessagesList = splitIntoClipboardMessages(ClipboardKind.Text, text);
    assert.equal(textMessagesList.length, 32);
    assert.equal(Buffer.compare(Buffer.from(groupTransfers(textMessagesList)[0].bytes), Buffer.from(text)), 0);

    const image = createPngLikeBytes(ClipboardMaxImageBytes, 6);
    const imageMessages = splitIntoClipboardMessages(ClipboardKind.Image, image);
    assert.equal(imageMessages.length, ClipboardMaxChunks);
    const payload = groupTransfers(imageMessages)[0];
    assert.equal(payload.bytes.length, ClipboardMaxImageBytes);
    assert.equal(fnv1a64Hex(payload.bytes), fnv1a64Hex(image));
    assert.equal(Buffer.compare(Buffer.from(payload.bytes), Buffer.from(image)), 0);
  });

  test('returns [] for empty, over-limit, unknown-kind and non-byte payloads', () => {
    assert.deepEqual(splitIntoClipboardMessages(ClipboardKind.Text, new Uint8Array(0)), []);
    assert.deepEqual(splitIntoClipboardMessages(ClipboardKind.Image, new Uint8Array(0)), []);
    assert.deepEqual(splitIntoClipboardMessages(ClipboardKind.Text, new Uint8Array(ClipboardMaxTextBytes + 1)), []);
    assert.deepEqual(splitIntoClipboardMessages(ClipboardKind.Image, new Uint8Array(ClipboardMaxImageBytes + 1)), []);
    assert.deepEqual(splitIntoClipboardMessages('html', utf8('<b>x</b>')), []);
    assert.deepEqual(splitIntoClipboardMessages('__proto__', utf8('x')), []);
    assert.deepEqual(splitIntoClipboardMessages(ClipboardKind.Text, 'not bytes'), []);
    assert.deepEqual(splitIntoClipboardMessages(ClipboardKind.Text, null), []);
    assert.equal(planClipboardTransfer(ClipboardKind.Text, new Uint8Array(0)), null);
  });

  test('every message is a valid wire message of at most 64 KB with 43,692 base64 characters in a full chunk', () => {
    const messages = splitIntoClipboardMessages(ClipboardKind.Image, createBytes(5 * ClipboardChunkBytes + 17, 3));
    assert.equal(messages.length, 6);
    for (const message of messages.slice(0, 5)) {
      assert.equal(message.data.length, ClipboardMaxBase64Chars);
    }
    assert.equal(messages[5].data.length, 24);
    for (const message of messages) {
      assert.ok(Buffer.byteLength(JSON.stringify(message)) <= 65536);
      assert.deepEqual(sanitizeClipboardMessage(message), message);
      assert.equal(message.total, 6);
      assert.equal(message.size, 5 * ClipboardChunkBytes + 17);
    }
    assert.deepEqual(messages.map((message) => message.index), [0, 1, 2, 3, 4, 5]);
    assert.equal(new Set(messages.map((message) => message.id)).size, 1);
  });

  test('uses a valid caller-supplied id and replaces an invalid one', () => {
    assert.equal(textMessages('x', 'my-id_01')[0].id, 'my-id_01');
    for (const bad of ['', 'has space', 'ünïcode', 'a'.repeat(33), 'semi;colon']) {
      const id = textMessages('x', bad)[0].id;
      assert.match(id, ClipboardTransferIdPattern);
      assert.notEqual(id, bad);
    }
  });

  test('buildClipboardMessage builds a single chunk of a planned transfer', () => {
    const bytes = createBytes(70000, 8);
    const plan = planClipboardTransfer(ClipboardKind.Image, bytes, { id: 'plan1' });
    assert.deepEqual({ ...plan }, { id: 'plan1', kind: 'image', mime: 'image/png', size: 70000, total: 3 });
    const last = buildClipboardMessage(plan, bytes, 2);
    assert.equal(last.index, 2);
    assert.equal(base64ToBytes(last.data).length, 70000 - 2 * ClipboardChunkBytes);
  });
});

describe('sanitizeClipboardMessage', () => {
  const twoChunkSize = ClipboardChunkBytes + 10;
  const valid = () => splitIntoClipboardMessages(ClipboardKind.Text, createBytes(twoChunkSize, 21), { id: 'abc' }).map((message) => ({ ...message }));

  test('accepts valid messages and returns a copy with only the known fields', () => {
    const [first, last] = valid();
    assert.deepEqual(sanitizeClipboardMessage(first), first);
    assert.deepEqual(sanitizeClipboardMessage(last), last);
    const noisy = { ...first, extra: 'x', __proto__: { polluted: true }, sessionToken: 't' };
    const clean = sanitizeClipboardMessage(noisy);
    assert.deepEqual(Object.keys(clean).sort(), ['data', 'id', 'index', 'kind', 'mime', 'size', 'total', 'type']);
    assert.notEqual(clean, noisy);
  });

  const mutations = [
    ['null', () => null],
    ['undefined', () => undefined],
    ['a string', () => 'clipboard'],
    ['an array', () => [valid()[0]]],
    ['a number', () => 5],
    ['wrong type', (m) => ({ ...m, type: 'clipboardx' })],
    ['missing type', (m) => ({ ...m, type: undefined })],
    ['the subscribe type', (m) => ({ ...m, type: 'clipboard_subscribe' })],
    ['missing id', (m) => ({ ...m, id: undefined })],
    ['numeric id', (m) => ({ ...m, id: 12345 })],
    ['empty id', (m) => ({ ...m, id: '' })],
    ['id longer than 32', (m) => ({ ...m, id: 'a'.repeat(33) })],
    ['id with a space', (m) => ({ ...m, id: 'a b' })],
    ['id with a dot', (m) => ({ ...m, id: 'a.b' })],
    ['id with a newline', (m) => ({ ...m, id: 'ab\n' })],
    ['id with unicode', (m) => ({ ...m, id: 'café' })],
    ['unknown kind', (m) => ({ ...m, kind: 'html', mime: 'text/html' })],
    ['file kind', (m) => ({ ...m, kind: 'file' })],
    ['text with the image mime', (m) => ({ ...m, mime: 'image/png' })],
    ['image with the text mime', (m) => ({ ...m, kind: 'image', mime: 'text/plain' })],
    ['jpeg mime', (m) => ({ ...m, kind: 'image', mime: 'image/jpeg' })],
    ['missing mime', (m) => ({ ...m, mime: undefined })],
    ['string index', (m) => ({ ...m, index: '0' })],
    ['fractional index', (m) => ({ ...m, index: 0.5 })],
    ['NaN index', (m) => ({ ...m, index: NaN })],
    ['Infinity index', (m) => ({ ...m, index: Infinity })],
    ['negative index', (m) => ({ ...m, index: -1 })],
    ['index equal to total', (m) => ({ ...m, index: 2 })],
    ['index beyond total', (m) => ({ ...m, index: 99 })],
    ['total zero', (m) => ({ ...m, total: 0 })],
    ['total 257', (m) => ({ ...m, total: 257, size: 256 * ClipboardChunkBytes + 1 })],
    ['fractional total', (m) => ({ ...m, total: 2.5 })],
    ['string total', (m) => ({ ...m, total: '2' })],
    ['size zero', (m) => ({ ...m, size: 0 })],
    ['negative size', (m) => ({ ...m, size: -5 })],
    ['fractional size', (m) => ({ ...m, size: 100.5 })],
    ['string size', (m) => ({ ...m, size: String(m.size) })],
    ['text over 1 MiB', (m) => ({ ...m, size: ClipboardMaxTextBytes + 1, total: 33 })],
    ['image over 8 MiB', (m) => ({ ...m, kind: 'image', mime: 'image/png', size: ClipboardMaxImageBytes + 1, total: 257 })],
    ['size too big for the total', (m) => ({ ...m, size: 2 * ClipboardChunkBytes + 1 })],
    ['size so small the last chunk would be empty', (m) => ({ ...m, size: ClipboardChunkBytes })],
    ['missing data', (m) => ({ ...m, data: undefined })],
    ['numeric data', (m) => ({ ...m, data: 12 })],
    ['empty data', (m) => ({ ...m, data: '' })],
    ['data over 43,692 characters', (m) => ({ ...m, data: `${m.data}AAAA` })],
    ['data with a non-base64 character', (m) => ({ ...m, data: `${m.data.slice(0, -4)}AA*A` })],
    ['data with whitespace', (m) => ({ ...m, data: ` ${m.data.slice(1)}` })],
    ['data without padding', (m) => ({ ...m, data: m.data.replace(/=+$/, '') })],
    ['non-final chunk decoding to fewer than 32768 bytes', (m) => ({ ...m, data: bytesToBase64(new Uint8Array(ClipboardChunkBytes - 1)) })],
    ['non-final chunk decoding to more than 32768 bytes', (m) => ({ ...m, data: bytesToBase64(new Uint8Array(ClipboardChunkBytes + 3)) })]
  ];
  for (const [label, mutate] of mutations) {
    test(`rejects ${label}`, () => {
      const [first] = valid();
      assert.equal(sanitizeClipboardMessage(mutate(first)), null);
    });
  }

  test('rejects a final chunk whose decoded length does not complete the size', () => {
    const [, last] = valid();
    assert.equal(sanitizeClipboardMessage({ ...last, data: bytesToBase64(new Uint8Array(9)) }), null);
    assert.equal(sanitizeClipboardMessage({ ...last, data: bytesToBase64(new Uint8Array(11)) }), null);
    assert.equal(sanitizeClipboardMessage({ ...last, data: bytesToBase64(new Uint8Array(ClipboardChunkBytes)) }), null);
    assert.notEqual(sanitizeClipboardMessage({ ...last, data: bytesToBase64(new Uint8Array(10)) }), null);
  });

  test('size and total must agree exactly: (total-1)*32768 < size <= total*32768', () => {
    const base = { type: 'clipboard', id: 'size', kind: 'image', mime: 'image/png', index: 0 };
    const chunk = (bytes) => bytesToBase64(new Uint8Array(bytes));
    assert.notEqual(sanitizeClipboardMessage({ ...base, total: 1, size: 1, data: chunk(1) }), null);
    assert.notEqual(sanitizeClipboardMessage({ ...base, total: 1, size: ClipboardChunkBytes, data: chunk(ClipboardChunkBytes) }), null);
    assert.equal(sanitizeClipboardMessage({ ...base, total: 1, size: ClipboardChunkBytes + 1, data: chunk(ClipboardChunkBytes) }), null);
    assert.equal(sanitizeClipboardMessage({ ...base, total: 2, size: ClipboardChunkBytes, data: chunk(ClipboardChunkBytes) }), null);
    assert.notEqual(sanitizeClipboardMessage({ ...base, total: 2, size: ClipboardChunkBytes + 1, data: chunk(ClipboardChunkBytes) }), null);
  });

  test('subscribe messages are control-plane messages, not clipboard chunks', () => {
    assert.deepEqual(createSubscribeMessage(true), { type: ClipboardSubscribeType, enabled: true });
    assert.deepEqual(createSubscribeMessage(false), { type: ClipboardSubscribeType, enabled: false });
    assert.deepEqual(createSubscribeMessage(0), { type: 'clipboard_subscribe', enabled: false });
    assert.equal(sanitizeClipboardMessage(createSubscribeMessage(true)), null);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Reassembly
// ---------------------------------------------------------------------------------------------------------------------

describe('ClipboardAssembler', () => {
  test('completes a transfer when the last chunk arrives and returns kind, mime and bytes', () => {
    const assembler = new ClipboardAssembler({ now: () => 0 });
    const bytes = createBytes(3 * ClipboardChunkBytes - 5, 31);
    const messages = splitIntoClipboardMessages(ClipboardKind.Image, bytes);
    assert.equal(assembler.accept(messages[0]), null);
    assert.equal(assembler.accept(messages[1]), null);
    assert.equal(assembler.hasOpenTransfer(), true);
    const done = assembler.accept(messages[2]);
    assert.equal(done.kind, 'image');
    assert.equal(done.mime, 'image/png');
    assert.equal(Buffer.compare(Buffer.from(done.bytes), Buffer.from(bytes)), 0);
    assert.equal(assembler.hasOpenTransfer(), false);
  });

  test('accepts chunks in any order', () => {
    const bytes = createBytes(4 * ClipboardChunkBytes, 32);
    const messages = splitIntoClipboardMessages(ClipboardKind.Image, bytes);
    const assembler = new ClipboardAssembler({ now: () => 0 });
    let done = null;
    for (const index of [3, 0, 2, 1]) {
      done = assembler.accept(messages[index]);
    }
    assert.equal(Buffer.compare(Buffer.from(done.bytes), Buffer.from(bytes)), 0);
  });

  test('tolerates duplicate chunks and completes exactly once', () => {
    const bytes = createBytes(2 * ClipboardChunkBytes, 33);
    const [first, second] = splitIntoClipboardMessages(ClipboardKind.Image, bytes);
    const assembler = new ClipboardAssembler({ now: () => 0 });
    assert.equal(assembler.accept(first), null);
    assert.equal(assembler.accept(first), null);
    assert.equal(assembler.accept(first), null);
    const done = assembler.accept(second);
    assert.equal(Buffer.compare(Buffer.from(done.bytes), Buffer.from(bytes)), 0);
    assert.equal(assembler.accept(second), null, 'a late duplicate of a finished transfer does not reopen it');
    assert.equal(assembler.accept(first), null);
    assert.equal(assembler.hasOpenTransfer(), false);
  });

  test('a chunk with a new id discards the unfinished older transfer', () => {
    const assembler = new ClipboardAssembler({ now: () => 0 });
    const older = splitIntoClipboardMessages(ClipboardKind.Image, createBytes(2 * ClipboardChunkBytes, 41), { id: 'older' });
    const newer = splitIntoClipboardMessages(ClipboardKind.Image, createBytes(2 * ClipboardChunkBytes, 42), { id: 'newer' });
    assert.equal(assembler.accept(older[0]), null);
    assert.equal(assembler.accept(newer[0]), null);
    assert.equal(assembler.accept(older[1]), null, 'the older transfer was superseded and cannot complete any more');
    const stillOpenNewer = assembler.accept(newer[1]);
    assert.equal(stillOpenNewer, null, 'the late chunk of the older id superseded the newer one in turn (ordered channels never do this)');
  });

  test('a superseded transfer never completes while the newer one does', () => {
    const assembler = new ClipboardAssembler({ now: () => 0 });
    const older = splitIntoClipboardMessages(ClipboardKind.Image, createBytes(2 * ClipboardChunkBytes, 43), { id: 'older' });
    const newerBytes = createBytes(2 * ClipboardChunkBytes, 44);
    const newer = splitIntoClipboardMessages(ClipboardKind.Image, newerBytes, { id: 'newer' });
    assembler.accept(older[0]);
    assembler.accept(newer[0]);
    const done = assembler.accept(newer[1]);
    assert.equal(Buffer.compare(Buffer.from(done.bytes), Buffer.from(newerBytes)), 0);
  });

  test('drops a transfer that is idle for 15 s, using the injected clock', () => {
    let nowMs = 100;
    const assembler = new ClipboardAssembler({ now: () => nowMs });
    const bytes = createBytes(2 * ClipboardChunkBytes, 51);
    const [first, second] = splitIntoClipboardMessages(ClipboardKind.Image, bytes, { id: 'idle' });

    assembler.accept(first);
    nowMs += ClipboardTransferIdleMs - 1;
    assert.equal(assembler.hasOpenTransfer(), true);
    assert.notEqual(assembler.accept(second), null, 'just inside the idle limit the transfer still completes');

    assembler.accept(splitIntoClipboardMessages(ClipboardKind.Image, bytes, { id: 'idle2' })[0]);
    nowMs += ClipboardTransferIdleMs;
    assert.equal(assembler.hasOpenTransfer(), false, 'a transfer idle for the full 15 s is discarded');
    assert.equal(assembler.accept(splitIntoClipboardMessages(ClipboardKind.Image, bytes, { id: 'idle2' })[1]), null, 'its late chunk starts a fresh transfer that cannot complete');
  });

  test('every accepted chunk restarts the idle timer', () => {
    let nowMs = 0;
    const assembler = new ClipboardAssembler({ now: () => nowMs });
    const bytes = createBytes(3 * ClipboardChunkBytes, 52);
    const messages = splitIntoClipboardMessages(ClipboardKind.Image, bytes);
    assembler.accept(messages[0]);
    nowMs += 14000;
    assembler.accept(messages[1]);
    nowMs += 14000;
    assert.notEqual(assembler.accept(messages[2]), null);
  });

  test('silently drops everything that violates the limits or the shape', () => {
    const assembler = new ClipboardAssembler({ now: () => 0 });
    const [first, second] = splitIntoClipboardMessages(ClipboardKind.Image, createBytes(2 * ClipboardChunkBytes, 61), { id: 'shape' });
    assert.equal(assembler.accept({ ...first, kind: 'html' }), null);
    assert.equal(assembler.accept({ ...first, total: 300 }), null);
    assert.equal(assembler.accept({ ...first, data: 'not base64!' }), null);
    assert.equal(assembler.accept(null), null);
    assert.equal(assembler.hasOpenTransfer(), false, 'invalid chunks never open a transfer');
    assert.equal(assembler.accept(first), null);
    assert.notEqual(assembler.accept(second), null);
  });

  test('a chunk that contradicts its own transfer (different total, size or kind) drops the whole transfer', () => {
    const bytes = createBytes(2 * ClipboardChunkBytes, 62);
    const messages = splitIntoClipboardMessages(ClipboardKind.Image, bytes, { id: 'liar' });
    const assembler = new ClipboardAssembler({ now: () => 0 });
    assembler.accept(messages[0]);
    const other = splitIntoClipboardMessages(ClipboardKind.Image, createBytes(3 * ClipboardChunkBytes, 63), { id: 'liar' });
    assert.equal(assembler.accept(other[1]), null);
    assert.equal(assembler.hasOpenTransfer(), false);
    assert.equal(assembler.accept(messages[1]), null, 'the original transfer cannot be completed after being dropped');
  });

  test('discard() forgets the open transfer', () => {
    const assembler = new ClipboardAssembler({ now: () => 0 });
    assembler.accept(splitIntoClipboardMessages(ClipboardKind.Image, createBytes(2 * ClipboardChunkBytes, 71))[0]);
    assert.equal(assembler.hasOpenTransfer(), true);
    assembler.discard();
    assert.equal(assembler.hasOpenTransfer(), false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Capability detection
// ---------------------------------------------------------------------------------------------------------------------

describe('detectBrowserFamily', () => {
  test('tells Chromium, Firefox and Safari apart (including Edge and iOS browsers)', () => {
    assert.equal(detectBrowserFamily(ChromeUserAgent), 'chromium');
    assert.equal(detectBrowserFamily(EdgeUserAgent), 'chromium');
    assert.equal(detectBrowserFamily(FirefoxUserAgent), 'firefox');
    assert.equal(detectBrowserFamily(SafariUserAgent), 'safari');
    assert.equal(detectBrowserFamily(IPhoneChromeUserAgent), 'safari', 'Chrome on iOS is WebKit');
    assert.equal(detectBrowserFamily(''), 'unknown');
    assert.equal(detectBrowserFamily(undefined, { brands: [{ brand: 'Chromium' }] }), 'chromium');
  });
});

describe('detectClipboardCapabilities', () => {
  const detect = (options) => detectClipboardCapabilities(createHarness(options).environment);

  test('Chromium over a secure context with permission "prompt" or "granted" reads automatically', async () => {
    for (const state of ['prompt', 'granted']) {
      const caps = await detect({ permissionState: state });
      assert.equal(caps.autoRead, true, state);
      assert.equal(caps.autoReadReason, '');
      assert.equal(caps.browser, 'chromium');
      assert.equal(caps.permissionState, state);
    }
  });

  test('a denied permission turns automatic reads off', async () => {
    const caps = await detect({ permissionState: 'denied' });
    assert.equal(caps.autoRead, false);
    assert.equal(caps.autoReadReason, 'permission-denied');
  });

  test('a Firefox-like permission error (unknown permission name) turns automatic reads off', async () => {
    const caps = await detect({ permissionQuery: async () => { throw new TypeError("'clipboard-read' (value of 'name' member of PermissionDescriptor) is not a valid value for enumeration PermissionName."); } });
    assert.equal(caps.autoRead, false);
    assert.equal(caps.autoReadReason, 'permission-unsupported');
  });

  test('a missing Permissions API turns automatic reads off', async () => {
    const caps = await detect({ noPermissions: true });
    assert.equal(caps.autoRead, false);
    assert.equal(caps.autoReadReason, 'permission-unsupported');
  });

  test('Firefox and Safari are treated as "no automatic read" even if they answered the permission query', async () => {
    assert.equal((await detect({ userAgent: FirefoxUserAgent })).autoReadReason, 'firefox');
    assert.equal((await detect({ userAgent: SafariUserAgent })).autoReadReason, 'safari');
    assert.equal((await detect({ userAgent: FirefoxUserAgent })).autoRead, false);
  });

  test('touch-primary devices only receive: coarse pointer, mobile user agent or userAgentData.mobile', async () => {
    assert.equal((await detect({ touch: true })).autoReadReason, 'touch-device');
    assert.equal((await detect({ userAgent: AndroidChromeUserAgent })).autoReadReason, 'touch-device');
    assert.equal((await detect({ userAgentData: { mobile: true, brands: [] } })).autoReadReason, 'touch-device');
    assert.equal((await detect({ touch: true })).autoRead, false);
  });

  test('an insecure context (plain http://<LAN IP>) never reads', async () => {
    const caps = await detect({ secure: false, clipboard: null });
    assert.equal(caps.autoRead, false);
    assert.equal(caps.autoReadReason, 'insecure-context');
    assert.equal(caps.secureContext, false);
  });

  test('a secure context without navigator.clipboard never reads', async () => {
    const caps = await detect({ clipboard: null });
    assert.equal(caps.autoRead, false);
    assert.equal(caps.autoReadReason, 'no-clipboard-api');
  });

  test('every reason has a human-readable description for the diagnostics log', () => {
    for (const reason of ['insecure-context', 'no-clipboard-api', 'touch-device', 'firefox', 'safari', 'permission-unsupported', 'permission-denied']) {
      assert.notEqual(describeAutoReadReason(reason), describeAutoReadReason('nope'), reason);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Local clipboard adapters
// ---------------------------------------------------------------------------------------------------------------------

describe('readLocalClipboard', () => {
  const read = (clipboard, extra = {}) => readLocalClipboard({ clipboard, ...extra });

  test('reads text as UTF-8 bytes', async () => {
    const result = await read(createFakeClipboard({ text: 'zażółć 日本 😀' }));
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'text');
    assert.equal(decoder.decode(result.bytes), 'zażółć 日本 😀');
  });

  test('reads a PNG image when there is no text', async () => {
    const image = createPngLikeBytes(5000);
    const result = await read(createFakeClipboard({ image }));
    assert.equal(result.kind, 'image');
    assert.deepEqual(Array.from(result.bytes), Array.from(image));
  });

  test('prefers text over an image when the clipboard holds both', async () => {
    const result = await read(createFakeClipboard({ text: 'caption', image: createPngLikeBytes(100) }));
    assert.equal(result.kind, 'text');
    assert.equal(decoder.decode(result.bytes), 'caption');
  });

  test('an empty clipboard is reported as empty, not as an error', async () => {
    const result = await read(createFakeClipboard());
    assert.equal(result.ok, true);
    assert.equal(result.empty, true);
    assert.equal(result.bytes, null);
  });

  test('payloads over the limits are flagged, not returned', async () => {
    const hugeText = await read(createFakeClipboard({ text: 'a'.repeat(ClipboardMaxTextBytes + 1) }));
    assert.equal(hugeText.tooLarge, true);
    assert.equal(hugeText.kind, 'text');
    assert.equal(hugeText.size, ClipboardMaxTextBytes + 1);
    assert.equal(hugeText.bytes, null);
    const hugeImage = await read(createFakeClipboard({ image: new Uint8Array(ClipboardMaxImageBytes + 1) }));
    assert.equal(hugeImage.tooLarge, true);
    assert.equal(hugeImage.kind, 'image');
    const exactText = await read(createFakeClipboard({ text: 'a'.repeat(ClipboardMaxTextBytes) }));
    assert.equal(exactText.tooLarge, false);
    assert.equal(exactText.bytes.length, ClipboardMaxTextBytes);
  });

  test('NotAllowedError becomes a result object with notAllowed set', async () => {
    const clipboard = createFakeClipboard({ text: 'x' });
    clipboard.state.readError = new FakeDomError('NotAllowedError', 'Read permission denied.');
    const result = await read(clipboard);
    assert.equal(result.ok, false);
    assert.equal(result.notAllowed, true);
    assert.equal(result.errorName, 'NotAllowedError');
    assert.equal(clipboard.state.readTextCalls, 0, 'a refused read is not retried with readText');
  });

  test('another read() error falls back to readText()', async () => {
    const clipboard = createFakeClipboard({ text: 'fallback text' });
    clipboard.read = async () => {
      throw new FakeDomError('NotFoundError', 'No valid data on clipboard.');
    };
    const result = await read(clipboard);
    assert.equal(decoder.decode(result.bytes), 'fallback text');
  });

  test('uses readText() when read() does not exist', async () => {
    const result = await read({ readText: async () => 'plain only' });
    assert.equal(decoder.decode(result.bytes), 'plain only');
  });

  test('a clipboard that exposes no usable format yields "empty"', async () => {
    const clipboard = {
      read: async () => [{ types: ['text/html'], getType: async () => new Blob(['<b>x</b>']) }],
      readText: async () => ''
    };
    const result = await read(clipboard);
    assert.equal(result.empty, true);
  });

  test('a missing clipboard API is reported as unsupported', async () => {
    const result = await read(undefined);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'unsupported');
    assert.equal(result.notAllowed, false);
  });

  test('never throws, whatever the clipboard does', async () => {
    const clipboard = { read: async () => { throw new Error('boom'); }, readText: async () => { throw new Error('boom'); } };
    const result = await read(clipboard);
    assert.equal(result.ok, false);
    assert.equal(result.errorName, 'Error');
  });
});

describe('writeLocalClipboard', () => {
  test('writes text through the async clipboard API (unicode intact)', async () => {
    const clipboard = createFakeClipboard();
    const result = await writeLocalClipboard({ clipboard }, ClipboardKind.Text, utf8('naïve 日本語 😀'));
    assert.deepEqual(result, { ok: true, method: 'clipboard-api' });
    assert.deepEqual(clipboard.state.textWrites, ['naïve 日本語 😀']);
  });

  test('writes an image as image/png through ClipboardItem', async () => {
    const clipboard = createFakeClipboard();
    const image = createPngLikeBytes(9000);
    const result = await writeLocalClipboard({ clipboard, ClipboardItem: FakeClipboardItem, BlobCtor: Blob }, ClipboardKind.Image, image);
    assert.equal(result.ok, true);
    assert.equal(clipboard.state.imageWrites.length, 1);
    assert.deepEqual(Array.from(clipboard.state.imageWrites[0]), Array.from(image));
  });

  test('falls back to a hidden textarea plus execCommand("copy") when navigator.clipboard is missing', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body><button id="keep">keep</button></body></html>');
    const documentObject = dom.window.document;
    const keep = documentObject.getElementById('keep');
    keep.focus();
    const executed = [];
    documentObject.execCommand = (command) => {
      const active = documentObject.activeElement;
      executed.push({ command, tag: active.tagName, value: active.value, readOnly: active.hasAttribute('readonly') });
      return true;
    };
    const result = await writeLocalClipboard({ clipboard: undefined, documentObject }, ClipboardKind.Text, utf8('plain http copy'));
    assert.deepEqual(result, { ok: true, method: 'exec-command' });
    assert.deepEqual(executed, [{ command: 'copy', tag: 'TEXTAREA', value: 'plain http copy', readOnly: true }]);
    assert.equal(documentObject.querySelectorAll('textarea').length, 0, 'the hidden textarea is removed again');
    assert.equal(documentObject.activeElement, keep, 'focus goes back to where it was');
    dom.window.close();
  });

  test('also falls back to the textarea when writeText is refused', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
    dom.window.document.execCommand = () => true;
    const clipboard = createFakeClipboard();
    clipboard.state.writeError = new FakeDomError('NotAllowedError');
    const result = await writeLocalClipboard({ clipboard, documentObject: dom.window.document }, ClipboardKind.Text, utf8('x'));
    assert.deepEqual(result, { ok: true, method: 'exec-command' });
    dom.window.close();
  });

  test('a refused write becomes a retryable result (needs focus or a user gesture)', async () => {
    const clipboard = createFakeClipboard();
    clipboard.state.writeError = new FakeDomError('NotAllowedError', 'Document is not focused.');
    const text = await writeLocalClipboard({ clipboard }, ClipboardKind.Text, utf8('x'));
    assert.equal(text.ok, false);
    assert.equal(text.retryable, true);
    assert.equal(text.notAllowed, true);
    const image = await writeLocalClipboard({ clipboard, ClipboardItem: FakeClipboardItem, BlobCtor: Blob }, ClipboardKind.Image, createPngLikeBytes(10));
    assert.equal(image.ok, false);
    assert.equal(image.retryable, true);
  });

  test('text on plain http without a usable execCommand is retryable, an image there is unsupported', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
    dom.window.document.execCommand = () => false;
    const text = await writeLocalClipboard({ clipboard: undefined, documentObject: dom.window.document }, ClipboardKind.Text, utf8('x'));
    assert.equal(text.ok, false);
    assert.equal(text.retryable, true);
    const image = await writeLocalClipboard({ clipboard: undefined, documentObject: dom.window.document }, ClipboardKind.Image, createPngLikeBytes(10));
    assert.equal(image.ok, false);
    assert.equal(image.reason, 'unsupported');
    assert.equal(image.retryable, false);
    dom.window.close();
  });

  test('rejects an unknown kind and non-byte input without throwing', async () => {
    assert.equal((await writeLocalClipboard({ clipboard: createFakeClipboard() }, 'html', utf8('x'))).ok, false);
    assert.equal((await writeLocalClipboard({ clipboard: createFakeClipboard() }, ClipboardKind.Text, 'string')).ok, false);
  });
});

describe('createClipboardEnvironment', () => {
  test('collects the browser APIs from a window and binds the timers to it', () => {
    const calls = [];
    const fakeWindow = {
      navigator: { clipboard: { marker: 1 }, userAgent: 'x' },
      document: { marker: 2 },
      isSecureContext: true,
      matchMedia: (query) => ({ matches: query === '(pointer: coarse)' }),
      ClipboardItem: FakeClipboardItem,
      Blob,
      TextDecoder,
      TextEncoder,
      setTimeout: (callback, delay) => { calls.push(['setTimeout', delay]); return 7; },
      clearTimeout: (handle) => calls.push(['clearTimeout', handle]),
      setInterval: (callback, delay) => { calls.push(['setInterval', delay]); return 8; },
      clearInterval: (handle) => calls.push(['clearInterval', handle])
    };
    const environment = createClipboardEnvironment(fakeWindow);
    assert.equal(environment.clipboard.marker, 1);
    assert.equal(environment.documentObject.marker, 2);
    assert.equal(environment.isSecureContext, true);
    assert.equal(environment.matchMedia('(pointer: coarse)').matches, true);
    assert.equal(environment.setTimeout(() => {}, 5), 7);
    assert.equal(environment.setInterval(() => {}, 6), 8);
    environment.clearTimeout(7);
    environment.clearInterval(8);
    assert.deepEqual(calls, [['setTimeout', 5], ['setInterval', 6], ['clearTimeout', 7], ['clearInterval', 8]]);
    assert.equal(typeof environment.now(), 'number');
  });

  test('an insecure window yields isSecureContext false and no clipboard', () => {
    const environment = createClipboardEnvironment({ navigator: {}, document: {}, setTimeout, clearTimeout, setInterval, clearInterval });
    assert.equal(environment.isSecureContext, false);
    assert.equal(environment.clipboard, undefined);
    assert.equal(environment.matchMedia, null);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Viewer session
// ---------------------------------------------------------------------------------------------------------------------

describe('ClipboardSyncSession: local -> host', () => {
  test('sends a non-empty clipboard once when control starts', async () => {
    const harness = createHarness({ initialClipboard: { text: 'copied before control' } });
    await harness.session.start();
    await flush();
    const payloads = harness.sentPayloads();
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].kind, 'text');
    assert.equal(decoder.decode(payloads[0].bytes), 'copied before control');
    assert.equal(harness.session.lastSentHash, fnv1a64Hex(utf8('copied before control')));
  });

  test('sends nothing when the clipboard is empty at the start and picks up the first copy at the next poll', async () => {
    const harness = createHarness();
    await harness.session.start();
    await flush();
    assert.equal(harness.sent.length, 0);
    setLocalText(harness.clipboard, 'first copy');
    await harness.clock.advance(1000);
    assert.equal(decoder.decode(harness.sentPayloads()[0].bytes), 'first copy');
  });

  test('only a changed clipboard is sent again: identical content is skipped, new content is sent', async () => {
    const harness = createHarness({ initialClipboard: { text: 'one' } });
    await harness.session.start();
    await harness.clock.advance(5000);
    assert.equal(harness.sentPayloads().length, 1, 'five polls with unchanged content send nothing more');
    setLocalText(harness.clipboard, 'two');
    await harness.clock.advance(1000);
    assert.deepEqual(harness.sentPayloads().map((payload) => decoder.decode(payload.bytes)), ['one', 'two']);
    setLocalText(harness.clipboard, 'one');
    await harness.clock.advance(1000);
    assert.deepEqual(harness.sentPayloads().map((payload) => decoder.decode(payload.bytes)), ['one', 'two', 'one'], 'going back to earlier content is a change');
  });

  test('polls once a second while the page is focused and never while it is not', async () => {
    const harness = createHarness();
    await harness.session.start();
    const afterStart = harness.clipboard.state.readCalls;
    await harness.clock.advance(3000);
    assert.equal(harness.clipboard.state.readCalls - afterStart, 3);
    harness.browser.documentObject.focused = false;
    await harness.clock.advance(5000);
    assert.equal(harness.clipboard.state.readCalls - afterStart, 3, 'no reads while the document has no focus');
    harness.browser.documentObject.focused = true;
    harness.browser.documentObject.visibilityState = 'hidden';
    await harness.clock.advance(3000);
    assert.equal(harness.clipboard.state.readCalls - afterStart, 3, 'no reads while the page is hidden');
  });

  test('window focus and visibilitychange (to visible) trigger an immediate sync', async () => {
    const harness = createHarness();
    await harness.session.start();
    harness.browser.documentObject.focused = false;
    setLocalText(harness.clipboard, 'copied elsewhere');
    await flush();
    assert.equal(harness.sent.length, 0);
    harness.browser.documentObject.focused = true;
    harness.browser.fire('window', 'focus');
    await flush();
    assert.equal(decoder.decode(harness.sentPayloads()[0].bytes), 'copied elsewhere');

    setLocalText(harness.clipboard, 'copied again');
    harness.browser.documentObject.visibilityState = 'hidden';
    harness.browser.fire('document', 'visibilitychange');
    await flush();
    assert.equal(harness.sentPayloads().length, 1, 'becoming hidden does not read');
    harness.browser.documentObject.visibilityState = 'visible';
    harness.browser.fire('document', 'visibilitychange');
    await flush();
    assert.equal(harness.sentPayloads().length, 2);
    assert.equal(decoder.decode(harness.sentPayloads()[1].bytes), 'copied again');
  });

  test('a burst of triggers costs one read, but a request made after a read started gets a fresh one', async () => {
    const harness = createHarness({ initialClipboard: { text: 'burst' } });
    await harness.session.start();
    await flush();
    const before = harness.clipboard.state.readCalls;
    const results = await Promise.all([
      harness.session.syncLocalNow('a'),
      harness.session.syncLocalNow('b'),
      harness.session.syncLocalNow('c')
    ]);
    assert.ok(harness.clipboard.state.readCalls - before <= 2, 'at most one running plus one shared queued read');
    assert.deepEqual(results.map((result) => result.status), ['unchanged', 'unchanged', 'unchanged']);
  });

  test('sends images (PNG) and prefers text over an image', async () => {
    const image = createPngLikeBytes(3 * ClipboardChunkBytes + 100, 77);
    const harness = createHarness({ initialClipboard: { image } });
    await harness.session.start();
    await flush();
    const payload = harness.sentPayloads()[0];
    assert.equal(payload.kind, 'image');
    assert.equal(Buffer.compare(Buffer.from(payload.bytes), Buffer.from(image)), 0);

    const both = createHarness({ initialClipboard: { text: 'text wins', image } });
    await both.session.start();
    await flush();
    assert.equal(both.sentPayloads()[0].kind, 'text');
  });

  test('an 8 MiB image goes out as 256 ordered chunks of one transfer and reassembles bit-exactly', async () => {
    const image = createPngLikeBytes(ClipboardMaxImageBytes, 9);
    const harness = createHarness({ initialClipboard: { image } });
    await harness.session.start();
    await flush();
    assert.equal(harness.sent.length, 256);
    assert.deepEqual(harness.sent.map((message) => message.index), Array.from({ length: 256 }, (_, index) => index));
    assert.equal(new Set(harness.sent.map((message) => message.id)).size, 1);
    const payload = harness.sentPayloads()[0];
    assert.equal(fnv1a64Hex(payload.bytes), fnv1a64Hex(image));
  });

  test('content over the limits is not sent and the warning shows sizes, never content', async () => {
    const harness = createHarness({ initialClipboard: { text: 'S'.repeat(ClipboardMaxTextBytes + 1) } });
    await harness.session.start();
    await harness.clock.advance(3000);
    assert.equal(harness.sent.length, 0);
    const warnings = harness.logs.filter((entry) => /over the .* limit/.test(entry.message));
    assert.equal(warnings.length, 1, 'logged once, not once per poll');
    assert.match(warnings[0].message, /1048577 bytes/);
    assert.equal(harness.logs.some((entry) => entry.message.includes('SSSS')), false);
  });

  test('never logs clipboard contents, only kinds, sizes and ids', async () => {
    const secret = 'SECRET-CLIPBOARD-CONTENT-12345';
    const harness = createHarness({ initialClipboard: { text: secret } });
    await harness.session.start();
    await flush();
    await harness.session.onRemoteMessage(textMessages(`${secret}-from-host`)[0]);
    harness.clipboard.state.readError = new FakeDomError('NotAllowedError', `Denied ${secret}`);
    await harness.clock.advance(2000);
    assert.ok(harness.logs.length >= 3);
    const everything = harness.logs.map((entry) => entry.message).join('\n');
    assert.equal(everything.includes(secret), false);
    assert.equal(everything.includes(bytesToBase64(utf8(secret))), false);
  });

  test('a clipboard that is not readable is reported once without disabling anything', async () => {
    const harness = createHarness({ initialClipboard: { text: 'x' } });
    harness.clipboard.state.readError = new FakeDomError('DataError', 'No valid data on clipboard.');
    await harness.session.start();
    await harness.clock.advance(4000);
    assert.equal(harness.session.canAutoRead(), true);
    assert.equal(harness.logs.filter((entry) => /Reading the clipboard failed/.test(entry.message)).length, 1);
  });

  test('a transport that refuses the first chunk fails the upload, retries on a later poll and does not spam the log', async () => {
    let accept = false;
    const harness = createHarness({ initialClipboard: { text: 'retry me' }, sendMessage: (message, sent) => { sent.push(message); return accept; } });
    await harness.session.start();
    await harness.clock.advance(1000);
    assert.equal(harness.session.lastSentHash, null, 'a failed transfer is not remembered as sent');
    await harness.clock.advance(1500);
    assert.equal(harness.sent.length, 1, 'no retry storm: the failed content is retried only after a short back-off');
    accept = true;
    await harness.clock.advance(1000);
    assert.equal(harness.session.lastSentHash, fnv1a64Hex(utf8('retry me')));
    assert.equal(harness.logs.filter((entry) => /could not be handed/.test(entry.message)).length, 1);
  });

  test('a transport that throws is contained and reported', async () => {
    const harness = createHarness({ initialClipboard: { text: 'x' }, sendMessage: () => { throw new FakeDomError('InvalidStateError'); } });
    await harness.session.start();
    await flush();
    assert.equal(harness.session.lastSentHash, null);
    assert.ok(harness.logs.some((entry) => /InvalidStateError/.test(entry.message)));
  });

  test('syncLocalNow reports what happened', async () => {
    const harness = createHarness();
    await harness.session.start();
    assert.equal((await harness.session.syncLocalNow('t')).status, 'empty');
    setLocalText(harness.clipboard, 'now');
    const sentResult = await harness.session.syncLocalNow('t');
    assert.equal(sentResult.status, 'sent');
    assert.equal(sentResult.hash, fnv1a64Hex(utf8('now')));
    assert.equal((await harness.session.syncLocalNow('t')).status, 'unchanged');
    harness.browser.documentObject.focused = false;
    assert.equal((await harness.session.syncLocalNow('t')).status, 'unfocused');
  });
});

describe('ClipboardSyncSession: host -> local and echo suppression', () => {
  test('writes a received transfer to the local clipboard', async () => {
    const harness = createHarness();
    await harness.session.start();
    const results = [];
    for (const message of textMessages('from the host')) {
      results.push(await harness.session.onRemoteMessage(message));
    }
    assert.deepEqual(results, ['written']);
    assert.deepEqual(harness.clipboard.state.textWrites, ['from the host']);
  });

  test('reassembles a multi-chunk image from out-of-order chunks and writes it as PNG', async () => {
    const harness = createHarness();
    await harness.session.start();
    const image = createPngLikeBytes(3 * ClipboardChunkBytes + 5, 12);
    const messages = splitIntoClipboardMessages(ClipboardKind.Image, image);
    assert.equal(await harness.session.onRemoteMessage(messages[2]), 'partial');
    assert.equal(await harness.session.onRemoteMessage(messages[0]), 'partial');
    assert.equal(await harness.session.onRemoteMessage(messages[3]), 'partial');
    assert.equal(await harness.session.onRemoteMessage(messages[1]), 'written');
    assert.equal(Buffer.compare(Buffer.from(harness.clipboard.state.imageWrites[0]), Buffer.from(image)), 0);
  });

  test('ignores invalid chunks', async () => {
    const harness = createHarness();
    await harness.session.start();
    const [message] = textMessages('x');
    assert.equal(await harness.session.onRemoteMessage({ ...message, kind: 'html' }), 'partial');
    assert.equal(await harness.session.onRemoteMessage(null), 'partial');
    assert.equal(harness.clipboard.state.textWrites.length, 0);
  });

  test('does not send back what it just wrote (text)', async () => {
    const harness = createHarness();
    await harness.session.start();
    await harness.session.onRemoteMessage(textMessages('host text')[0]);
    await harness.clock.advance(5000);
    assert.equal(harness.sent.length, 0);
    assert.equal(harness.session.lastWrittenHash, fnv1a64Hex(utf8('host text')));
  });

  test('does not send back a newline-normalised copy of what it wrote (Windows CRLF round trip)', async () => {
    const harness = createHarness({ initialClipboard: { normalizeText: (value) => value.replace(/\r\n/g, '\n') } });
    await harness.session.start();
    await harness.session.onRemoteMessage(textMessages('line one\r\nline two\r\n')[0]);
    assert.equal(harness.clipboard.state.text, 'line one\nline two\n', 'the fake clipboard really normalised the text');
    await harness.clock.advance(5000);
    assert.equal(harness.sent.length, 0);
  });

  test('does not send back a re-encoded copy of a written image (the OS clipboard re-encodes PNGs)', async () => {
    const reencodeImage = (bytes) => {
      const copy = new Uint8Array(bytes.length + 3);
      copy.set(bytes);
      copy.set([1, 2, 3], bytes.length);
      return copy;
    };
    const harness = createHarness({ initialClipboard: { reencodeImage } });
    await harness.session.start();
    const messages = splitIntoClipboardMessages(ClipboardKind.Image, createPngLikeBytes(2 * ClipboardChunkBytes, 15));
    for (const message of messages) {
      await harness.session.onRemoteMessage(message);
    }
    assert.equal(harness.clipboard.state.imageWrites.length, 1);
    await harness.clock.advance(5000);
    assert.equal(harness.sent.length, 0, 'the read-back hash was learned right after the write');
  });

  test('a real local change after a remote write is still sent', async () => {
    const harness = createHarness();
    await harness.session.start();
    await harness.session.onRemoteMessage(textMessages('host text')[0]);
    setLocalText(harness.clipboard, 'my own copy');
    await harness.clock.advance(1000);
    assert.deepEqual(harness.sentPayloads().map((payload) => decoder.decode(payload.bytes)), ['my own copy']);
    setLocalText(harness.clipboard, 'host text');
    await harness.clock.advance(1000);
    assert.equal(harness.sentPayloads().length, 2, 'copying the host\'s old text again is a change once something else was synced in between');
  });

  test('an identical remote item is written again (the host copied it again)', async () => {
    const harness = createHarness();
    await harness.session.start();
    await harness.session.onRemoteMessage(textMessages('same')[0]);
    await harness.session.onRemoteMessage(textMessages('same')[0]);
    assert.deepEqual(harness.clipboard.state.textWrites, ['same', 'same']);
  });

  test('keeps only the newest item while the page is in the background and writes it on focus', async () => {
    const harness = createHarness();
    await harness.session.start();
    harness.browser.documentObject.focused = false;
    assert.equal(await harness.session.onRemoteMessage(textMessages('older')[0]), 'pending');
    assert.equal(await harness.session.onRemoteMessage(textMessages('newest')[0]), 'pending');
    await harness.clock.advance(3000);
    assert.deepEqual(harness.clipboard.state.textWrites, [], 'nothing is written while unfocused');
    assert.equal(decoder.decode(harness.session.pendingWrite.bytes), 'newest');

    harness.browser.documentObject.focused = true;
    harness.browser.fire('window', 'focus');
    await flush();
    assert.deepEqual(harness.clipboard.state.textWrites, ['newest']);
    assert.equal(harness.session.pendingWrite, null);
    await harness.clock.advance(3000);
    assert.equal(harness.sent.length, 0, 'and it is not echoed back');
  });

  test('the pending item is also written when only visibilitychange or the poll notices the page is active again', async () => {
    const harness = createHarness();
    await harness.session.start();
    harness.browser.documentObject.focused = false;
    await harness.session.onRemoteMessage(textMessages('via visibility')[0]);
    harness.browser.documentObject.focused = true;
    harness.browser.fire('document', 'visibilitychange');
    await flush();
    assert.deepEqual(harness.clipboard.state.textWrites, ['via visibility']);

    harness.browser.documentObject.focused = false;
    await harness.session.onRemoteMessage(textMessages('via poll')[0]);
    harness.browser.documentObject.focused = true;
    await harness.clock.advance(1000);
    assert.deepEqual(harness.clipboard.state.textWrites, ['via visibility', 'via poll']);
  });

  test('when both PCs changed while the page was away, the local copy wins and no stale host item overwrites it', async () => {
    const harness = createHarness();
    await harness.session.start();
    harness.browser.documentObject.focused = false;
    await harness.session.onRemoteMessage(textMessages('host changed')[0]);
    setLocalText(harness.clipboard, 'local changed');
    harness.browser.documentObject.focused = true;
    harness.browser.fire('window', 'focus');
    await flush();
    assert.deepEqual(harness.sentPayloads().map((payload) => decoder.decode(payload.bytes)), ['local changed']);
    assert.deepEqual(harness.clipboard.state.textWrites, [], 'the pending host item was dropped, so the two clipboards agree');
    assert.equal(harness.session.pendingWrite, null);
  });

  test('a write refused by the browser is retried at the next user gesture, not on every poll', async () => {
    const harness = createHarness();
    await harness.session.start();
    harness.clipboard.state.writeError = new FakeDomError('NotAllowedError', 'needs a user gesture');
    assert.equal(await harness.session.onRemoteMessage(textMessages('gesture text')[0]), 'blocked');
    assert.equal(harness.session.pendingWrite.waitingFor, 'gesture');
    assert.equal(harness.session.lastWrittenHash, null, 'a failed write does not claim the content was written');
    await harness.clock.advance(5000);
    assert.deepEqual(harness.clipboard.state.textWrites, []);

    harness.clipboard.state.writeError = null;
    harness.browser.fire('window', 'keydown');
    harness.browser.fire('window', 'pointerdown');
    await flush();
    assert.deepEqual(harness.clipboard.state.textWrites, ['gesture text'], 'written once even though two gestures arrived back to back');
    assert.equal(harness.session.pendingWrite, null);
    assert.equal(harness.logs.filter((entry) => /did not allow writing/.test(entry.message)).length, 1);
  });

  test('without the async clipboard API (plain http) text falls back to the hidden textarea', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { pretendToBeVisual: true });
    const documentObject = dom.window.document;
    const copied = [];
    documentObject.execCommand = () => {
      copied.push(documentObject.activeElement.value);
      return true;
    };
    documentObject.hasFocus = () => true;
    const harness = createHarness({ secure: false, clipboard: null, documentObject });
    await harness.session.start();
    assert.equal(harness.session.autoReadAllowed, false);
    assert.equal(await harness.session.onRemoteMessage(textMessages('over plain http')[0]), 'written');
    assert.deepEqual(copied, ['over plain http']);
    dom.window.close();
  });

  test('an image that cannot be written (no ClipboardItem) is reported once and not retried forever', async () => {
    const harness = createHarness();
    harness.environment.ClipboardItem = undefined;
    await harness.session.start();
    const messages = splitIntoClipboardMessages(ClipboardKind.Image, createPngLikeBytes(1000));
    assert.equal(await harness.session.onRemoteMessage(messages[0]), 'failed');
    assert.equal(harness.session.pendingWrite, null);
    assert.equal(harness.logs.filter((entry) => /Writing image/.test(entry.message)).length, 1);
  });
});

describe('ClipboardSyncSession: uploads never overlap', () => {
  test('a newer local change replaces a queued one while an upload is running', async () => {
    const image = createPngLikeBytes(3 * ClipboardChunkBytes, 21);
    const harness = createHarness({ initialClipboard: { image }, gated: true });
    await harness.session.start();
    await flush();
    assert.equal(harness.sent.length, 1, 'the first chunk of X is waiting in the transport');

    setLocalText(harness.clipboard, 'Y queued');
    const second = harness.session.syncLocalNow('second');
    await flush();
    setLocalText(harness.clipboard, 'Z newest');
    const third = harness.session.syncLocalNow('third');
    await flush();
    assert.equal(harness.sent.length, 1, 'still only X is on the wire: never two uploads at once');

    assert.equal((await second).status, 'superseded');
    harness.releaseAll();
    await flush();
    harness.releaseAll();
    await flush();
    harness.releaseAll();
    await flush();
    harness.releaseAll();
    assert.equal((await third).status, 'sent');
    const payloads = harness.sentPayloads();
    assert.deepEqual(payloads.map((payload) => payload.kind), ['image', 'text']);
    assert.equal(decoder.decode(payloads[1].bytes), 'Z newest');
    assert.equal(harness.sent.some((message) => message.kind === 'text' && decoder.decode(base64ToBytes(message.data)) === 'Y queued'), false, 'Y was never sent');
    assert.equal(harness.session.lastSentHash, fnv1a64Hex(utf8('Z newest')));
  });

  test('the same content is not queued behind its own upload by the next poll', async () => {
    const harness = createHarness({ initialClipboard: { image: createPngLikeBytes(2 * ClipboardChunkBytes, 22) }, gated: true });
    await harness.session.start();
    await harness.clock.advance(3000);
    assert.equal(harness.sent.length, 1);
    harness.releaseAll();
    await harness.clock.advance(100);
    harness.releaseAll();
    await harness.clock.advance(3000);
    assert.equal(harness.sentPayloads().length, 1, 'one transfer in total');
  });

  test('going back to the content that is currently uploading cancels the queued replacement', async () => {
    const harness = createHarness({ initialClipboard: { image: createPngLikeBytes(2 * ClipboardChunkBytes, 23) }, gated: true });
    const image = harness.clipboard.state.image;
    await harness.session.start();
    await flush();
    setLocalText(harness.clipboard, 'queued text');
    harness.session.syncLocalNow('queue');
    await flush();
    setLocalImage(harness.clipboard, image);
    const back = await harness.session.syncLocalNow('back');
    assert.equal(back.status, 'unchanged', 'the local clipboard equals what the host is about to hold');
    harness.releaseAll();
    await flush();
    harness.releaseAll();
    await flush();
    assert.deepEqual(harness.sentPayloads().map((payload) => payload.kind), ['image']);
  });

  test('a remote write cancels the queued upload and stops the running one at the next chunk', async () => {
    const image = createPngLikeBytes(4 * ClipboardChunkBytes, 24);
    const harness = createHarness({ initialClipboard: { image }, gated: true });
    await harness.session.start();
    await flush();
    setLocalText(harness.clipboard, 'queued local');
    harness.session.syncLocalNow('queue');
    await flush();

    await harness.session.onRemoteMessage(textMessages('host wins')[0]);
    assert.deepEqual(harness.clipboard.state.textWrites, ['host wins']);
    harness.releaseAll();
    await flush();
    harness.releaseAll();
    await flush();
    assert.equal(harness.sent.length, 1, 'the running upload stopped after its current chunk and the queued one never started');
    assert.equal(harness.session.lastSentHash, null);
    await harness.clock.advance(3000);
    assert.equal(harness.sent.length, 1, 'and the host\'s text is not echoed back');
    await harness.session.whenOutboundIdle();
  });
});

describe('ClipboardSyncSession: automatic reading switched off', () => {
  async function startAndPoke(options) {
    const harness = createHarness({ initialClipboard: { text: 'private text' }, ...options });
    await harness.session.start();
    harness.browser.fire('window', 'focus');
    harness.browser.fire('document', 'visibilitychange');
    await harness.clock.advance(5000);
    return harness;
  }

  function assertNeverReads(harness) {
    assert.equal(harness.session.autoReadAllowed, false);
    assert.equal(harness.session.canAutoRead(), false);
    assert.equal(harness.clipboard.state.readCalls, 0);
    assert.equal(harness.clipboard.state.readTextCalls, 0);
    assert.equal(harness.sent.length, 0);
  }

  test('Firefox-like permission error: no reads, no poll, no sends; receiving still works', async () => {
    const harness = await startAndPoke({ permissionQuery: async () => { throw new TypeError('not a valid PermissionName'); } });
    assertNeverReads(harness);
    assert.equal(await harness.session.onRemoteMessage(textMessages('host text')[0]), 'written');
    assert.deepEqual(harness.clipboard.state.textWrites, ['host text']);
    assert.equal(harness.logs.filter((entry) => /not read automatically/.test(entry.message)).length, 1);
  });

  test('Firefox and Safari user agents never read', async () => {
    assertNeverReads(await startAndPoke({ userAgent: FirefoxUserAgent }));
    assertNeverReads(await startAndPoke({ userAgent: SafariUserAgent }));
  });

  test('touch-primary devices never read', async () => {
    assertNeverReads(await startAndPoke({ touch: true }));
    assertNeverReads(await startAndPoke({ userAgent: AndroidChromeUserAgent }));
  });

  test('an insecure context never reads and still receives through the hidden textarea', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { pretendToBeVisual: true });
    dom.window.document.execCommand = () => true;
    dom.window.document.hasFocus = () => true;
    const harness = await startAndPoke({ secure: false, clipboard: null, documentObject: dom.window.document });
    assert.equal(harness.session.autoReadAllowed, false);
    assert.equal(harness.sent.length, 0);
    assert.equal(harness.logs.filter((entry) => /secure context/.test(entry.message)).length, 1);
    dom.window.close();
  });

  test('a denied clipboard-read permission never reads', async () => {
    assertNeverReads(await startAndPoke({ permissionState: 'denied' }));
  });

  test('prepareForPaste resolves immediately when automatic reading is off', async () => {
    const harness = await startAndPoke({ userAgent: FirefoxUserAgent });
    let resolved = false;
    harness.session.prepareForPaste({ timeoutMs: 4000 }).then(() => {
      resolved = true;
    });
    await flush();
    assert.equal(resolved, true, 'no timer needed');
  });

  test('NotAllowedError on a read turns automatic reading off for the session and is logged once', async () => {
    const harness = createHarness({ initialClipboard: { text: 'x' } });
    harness.clipboard.state.readError = new FakeDomError('NotAllowedError', 'Read permission denied.');
    await harness.session.start();
    await harness.clock.advance(5000);
    assert.equal(harness.session.autoReadAllowed, false);
    assert.equal(harness.session.canAutoRead(), false);
    assert.equal(harness.clipboard.state.readCalls, 1, 'no further reads after the refusal');
    const blocked = harness.logs.filter((entry) => /refused to let this page read the clipboard/.test(entry.message));
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].level, 'WARN');
    harness.clipboard.state.readError = null;
    harness.browser.fire('window', 'focus');
    await harness.clock.advance(2000);
    assert.equal(harness.clipboard.state.readCalls, 1, 'not even on focus');
    assert.equal(harness.sent.length, 0);
  });

  test('a NotAllowedError caused only by a lost focus does not switch reading off', async () => {
    const harness = createHarness({ initialClipboard: { text: 'x' }, requireFocus: true });
    await harness.session.start();
    await flush();
    harness.session.environment.documentObject.focused = false;
    const racing = harness.session.readLocal();
    await racing;
    assert.equal(harness.session.autoReadAllowed, true);
    assert.equal(harness.logs.some((entry) => /refused to let this page read/.test(entry.message)), false);
  });
});

describe('ClipboardSyncSession.prepareForPaste', () => {
  test('resolves right after comparing when nothing changed, without sending anything', async () => {
    const harness = createHarness({ initialClipboard: { text: 'already synced' } });
    await harness.session.start();
    await flush();
    const sentBefore = harness.sent.length;
    await harness.session.prepareForPaste({ timeoutMs: ClipboardPasteTimeoutMs });
    assert.equal(harness.sent.length, sentBefore);
  });

  test('sends a changed clipboard first and resolves only after the last chunk was handed to the transport', async () => {
    const harness = createHarness({ gated: true });
    await harness.session.start();
    await flush();
    setLocalImage(harness.clipboard, createPngLikeBytes(3 * ClipboardChunkBytes, 31));
    let resolved = false;
    harness.session.prepareForPaste({ timeoutMs: ClipboardPasteTimeoutMs }).then(() => {
      resolved = true;
    });
    await flush();
    assert.equal(harness.sent.length, 1);
    assert.equal(resolved, false);
    harness.releaseNext();
    await flush();
    assert.equal(harness.sent.length, 2);
    assert.equal(resolved, false);
    harness.releaseNext();
    await flush();
    assert.equal(resolved, false, 'the third chunk is handed over but not yet accepted');
    harness.releaseNext();
    await flush();
    assert.equal(resolved, true);
    assert.equal(harness.sentPayloads().length, 1);
  });

  test('also waits for an upload of the same content that is already running', async () => {
    const harness = createHarness({ initialClipboard: { image: createPngLikeBytes(2 * ClipboardChunkBytes, 32) }, gated: true });
    await harness.session.start();
    await flush();
    let resolved = false;
    harness.session.prepareForPaste().then(() => {
      resolved = true;
    });
    await flush();
    assert.equal(resolved, false, 'the host would still paste the old clipboard');
    harness.releaseAll();
    await flush();
    harness.releaseAll();
    await flush();
    assert.equal(resolved, true);
    assert.equal(harness.sentPayloads().length, 1, 'and it did not start a second transfer');
  });

  test('gives up after the timeout (4 s for a paste) while the transport is stuck, and never rejects', async () => {
    const harness = createHarness({ gated: true });
    await harness.session.start();
    await flush();
    setLocalText(harness.clipboard, 'stuck behind a full channel');
    let outcome = 'pending';
    harness.session.prepareForPaste({ timeoutMs: ClipboardPasteTimeoutMs }).then(() => { outcome = 'resolved'; }, () => { outcome = 'rejected'; });
    await harness.clock.advance(ClipboardPasteTimeoutMs - 1);
    assert.equal(outcome, 'pending');
    await harness.clock.advance(1);
    assert.equal(outcome, 'resolved');
    assert.equal(harness.clock.pendingTimers() >= 1, true);
  });

  test('has a shorter default for copy/cut and honours a custom timeout', async () => {
    assert.equal(ClipboardPasteTimeoutMs, 4000);
    assert.ok(ClipboardCopyTimeoutMs < ClipboardPasteTimeoutMs);
    const harness = createHarness({ gated: true });
    await harness.session.start();
    await flush();
    setLocalText(harness.clipboard, 'x');
    let resolved = false;
    harness.session.prepareForPaste({ timeoutMs: 250 }).then(() => { resolved = true; });
    await harness.clock.advance(249);
    assert.equal(resolved, false);
    await harness.clock.advance(1);
    assert.equal(resolved, true);
  });

  test('never rejects even when the clipboard throws or hangs', async () => {
    const throwing = createHarness({ initialClipboard: { text: 'x' } });
    await throwing.session.start();
    await flush();
    throwing.clipboard.state.readError = new FakeDomError('DataError');
    await throwing.session.prepareForPaste({ timeoutMs: 100 });

    const hanging = createHarness({ initialClipboard: { text: 'x' } });
    await hanging.session.start();
    await flush();
    hanging.clipboard.read = () => new Promise(() => {});
    let resolved = false;
    hanging.session.prepareForPaste({ timeoutMs: 4000 }).then(() => { resolved = true; });
    await hanging.clock.advance(4000);
    assert.equal(resolved, true);
  });

  test('a read that hangs for 15 s is abandoned so later syncs are not blocked forever', async () => {
    const harness = createHarness({ initialClipboard: { text: 'x' } });
    await harness.session.start();
    await flush();
    let calls = 0;
    const originalRead = harness.clipboard.read.bind(harness.clipboard);
    harness.clipboard.read = (...args) => {
      calls += 1;
      return calls === 1 ? new Promise(() => {}) : originalRead(...args);
    };
    setLocalText(harness.clipboard, 'after the hang');
    await harness.clock.advance(1000);
    assert.equal(harness.sent.length, 1, 'only the initial transfer so far: the first poll read is hanging');
    await harness.clock.advance(16000);
    assert.equal(harness.sentPayloads().map((payload) => decoder.decode(payload.bytes)).includes('after the hang'), true);
  });
});

describe('ClipboardSyncSession.stop', () => {
  test('makes every trigger inert and removes the listeners and the timer', async () => {
    const harness = createHarness({ initialClipboard: { text: 'before stop' } });
    await harness.session.start();
    await flush();
    assert.ok(harness.browser.listenerCount() >= 4);
    harness.session.stop();
    assert.equal(harness.browser.listenerCount(), 0);
    assert.equal(harness.clock.pendingTimers(), 0);
    assert.equal(harness.session.isRunning(), false);

    const reads = harness.clipboard.state.readCalls;
    const sent = harness.sent.length;
    setLocalText(harness.clipboard, 'after stop');
    harness.browser.fire('window', 'focus');
    harness.browser.fire('document', 'visibilitychange');
    harness.browser.fire('window', 'keydown');
    await harness.clock.advance(10000);
    assert.equal(harness.clipboard.state.readCalls, reads);
    assert.equal(harness.sent.length, sent);

    assert.equal(await harness.session.onRemoteMessage(textMessages('late host item')[0]), 'inactive');
    assert.deepEqual(harness.clipboard.state.textWrites, []);
    assert.equal((await harness.session.syncLocalNow('late')).status, 'inactive');
    await harness.session.prepareForPaste({ timeoutMs: 4000 });
    await harness.session.whenOutboundIdle();
    assert.equal(harness.clipboard.state.readCalls, reads);
  });

  test('aborts the running upload at the next chunk, drops the queue and releases paste waiters at once', async () => {
    const harness = createHarness({ initialClipboard: { image: createPngLikeBytes(4 * ClipboardChunkBytes, 41) }, gated: true });
    await harness.session.start();
    await flush();
    setLocalText(harness.clipboard, 'queued');
    harness.session.syncLocalNow('queue');
    await flush();
    let pasteResolved = false;
    harness.session.prepareForPaste({ timeoutMs: 60000 }).then(() => { pasteResolved = true; });
    await flush();
    assert.equal(pasteResolved, false);

    harness.session.stop();
    await flush();
    assert.equal(pasteResolved, true, 'a paste waiting on the gate is released the moment control ends');
    harness.releaseAll();
    await flush();
    harness.releaseAll();
    await flush();
    assert.equal(harness.sent.length, 1, 'no further chunk after stop');
  });

  test('is idempotent and a stopped session cannot be started again', async () => {
    const harness = createHarness();
    await harness.session.start();
    harness.session.stop();
    harness.session.stop();
    await harness.session.start();
    assert.equal(harness.session.isRunning(), false);
    assert.equal(harness.browser.listenerCount(), 0);
  });

  test('start() twice does not register the listeners twice', async () => {
    const harness = createHarness();
    await harness.session.start();
    const count = harness.browser.listenerCount();
    await harness.session.start();
    assert.equal(harness.browser.listenerCount(), count);
  });

  test('results of reads that finish after stop() are ignored', async () => {
    const harness = createHarness();
    await harness.session.start();
    await flush();
    let release = null;
    harness.clipboard.read = () => new Promise((resolve) => {
      release = () => resolve([{ types: ['text/plain'], getType: async () => new Blob(['late']) }]);
    });
    const pending = harness.session.syncLocalNow('slow');
    await flush();
    harness.session.stop();
    release();
    assert.equal((await pending).status, 'inactive');
    assert.equal(harness.sent.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Transport helpers
// ---------------------------------------------------------------------------------------------------------------------

describe('createClipboardTransport', () => {
  function createRoutes(clock) {
    const state = { channelOpen: true, socketReady: true, buffered: 0, channelSent: [], socketSent: [] };
    const routes = [
      {
        name: 'datachannel',
        isAvailable: () => state.channelOpen,
        send: (message) => { state.channelSent.push(message); return true; },
        getBufferedAmount: () => state.buffered
      },
      {
        name: 'socket',
        isAvailable: () => state.socketReady,
        send: (message) => { state.socketSent.push(message); return true; }
      }
    ];
    const transport = createClipboardTransport({
      routes,
      sleep: (ms) => new Promise((resolve) => clock.setTimeout(resolve, ms)),
      now: clock.now
    });
    return { state, transport };
  }

  const chunks = (id, count) => Array.from({ length: count }, (_, index) => ({ id, index }));

  test('prefers the DataChannel and falls back to the socket when it is not open', async () => {
    const clock = createClock();
    const { state, transport } = createRoutes(clock);
    assert.equal(await transport.send({ id: 'a', index: 0 }), true);
    state.channelOpen = false;
    assert.equal(await transport.send({ id: 'b', index: 0 }), true);
    assert.deepEqual(state.channelSent.map((m) => m.id), ['a']);
    assert.deepEqual(state.socketSent.map((m) => m.id), ['b']);
  });

  test('never splits a transfer across channels: the route is pinned with the first chunk', async () => {
    const clock = createClock();
    const { state, transport } = createRoutes(clock);
    const [first, second, third] = chunks('t1', 3);
    assert.equal(await transport.send(first), true);
    state.channelOpen = false;
    assert.equal(await transport.send(second), false, 'the DataChannel closed mid-transfer: the chunk is not diverted to the socket');
    assert.equal(await transport.send(third), false);
    assert.deepEqual(state.socketSent, []);
    assert.equal(await transport.send({ id: 't2', index: 0 }), true, 'the next transfer may use the other channel');
    assert.deepEqual(state.socketSent.map((m) => m.id), ['t2']);
    state.channelOpen = true;
    assert.equal(await transport.send({ id: 't2', index: 1 }), true);
    assert.deepEqual(state.socketSent.map((m) => m.id), ['t2', 't2'], 't2 stays on the socket although the DataChannel is back');
  });

  test('returns false when no channel is available', async () => {
    const clock = createClock();
    const { state, transport } = createRoutes(clock);
    state.channelOpen = false;
    state.socketReady = false;
    assert.equal(await transport.send({ id: 'x', index: 0 }), false);
  });

  test('waits for the DataChannel buffer to drain below the high-water mark before sending', async () => {
    const clock = createClock();
    const { state, transport } = createRoutes(clock);
    state.buffered = ClipboardBufferHighWaterBytes + 1;
    let done = false;
    transport.send({ id: 'p', index: 0 }).then(() => { done = true; });
    await clock.advance(500);
    assert.equal(done, false);
    assert.equal(state.channelSent.length, 0);
    state.buffered = ClipboardBufferHighWaterBytes;
    await clock.advance(10);
    assert.equal(done, true);
    assert.equal(state.channelSent.length, 1);
  });

  test('gives up when the buffer never drains (10 s), so a dead channel cannot stall a transfer for ever', async () => {
    const clock = createClock();
    const { state, transport } = createRoutes(clock);
    state.buffered = 10 * 1024 * 1024;
    let result = null;
    transport.send({ id: 'p', index: 0 }).then((value) => { result = value; });
    await clock.advance(9990);
    assert.equal(result, null);
    await clock.advance(20);
    assert.equal(result, false);
  });

  test('the socket route is never back-pressured', async () => {
    const clock = createClock();
    const { state, transport } = createRoutes(clock);
    state.channelOpen = false;
    state.buffered = 1e9;
    assert.equal(await transport.send({ id: 's', index: 0 }), true);
  });

  test('reset() forgets the pinned route', async () => {
    const clock = createClock();
    const { state, transport } = createRoutes(clock);
    await transport.send({ id: 'same', index: 0 });
    state.channelOpen = false;
    transport.reset();
    assert.equal(await transport.send({ id: 'same', index: 1 }), true);
    assert.deepEqual(state.socketSent.map((m) => m.index), [1]);
  });
});

describe('ClipboardRelay', () => {
  function createRelay() {
    const delivered = [];
    const logs = [];
    let accept = true;
    let resets = 0;
    const gates = [];
    const transport = {
      send: (message) => {
        if (gates.length > 0 && gates[0].hold) {
          return new Promise((resolve) => { gates[0].waiting.push(() => resolve(accept)); }).then((value) => { if (value) delivered.push(message); return value; });
        }
        if (accept) {
          delivered.push(message);
        }
        return Promise.resolve(accept);
      },
      reset: () => { resets += 1; }
    };
    const relay = new ClipboardRelay({ transport, log: (message, level) => logs.push({ message, level }) });
    return {
      relay,
      delivered,
      logs,
      setAccept: (value) => { accept = value; },
      resets: () => resets,
      hold: () => { gates.unshift({ hold: true, waiting: [] }); return gates[0]; }
    };
  }

  test('forwards chunks one at a time, in order', async () => {
    const env = createRelay();
    for (const index of [0, 1, 2, 3]) {
      env.relay.forward({ id: 'a', kind: 'text', index });
    }
    await flush();
    assert.deepEqual(env.delivered.map((m) => m.index), [0, 1, 2, 3]);
  });

  test('a chunk of a newer transfer discards what is still queued of the older one', async () => {
    const env = createRelay();
    const gate = env.hold();
    env.relay.forward({ id: 'old', kind: 'text', index: 0 });
    await flush();
    env.relay.forward({ id: 'old', kind: 'text', index: 1 });
    env.relay.forward({ id: 'old', kind: 'text', index: 2 });
    env.relay.forward({ id: 'new', kind: 'text', index: 0 });
    env.relay.forward({ id: 'new', kind: 'text', index: 1 });
    gate.hold = false;
    gate.waiting.shift()();
    await flush();
    assert.deepEqual(env.delivered.map((m) => `${m.id}${m.index}`), ['old0', 'new0', 'new1']);
  });

  test('abandons a transfer whose channel is lost and keeps quiet about it afterwards', async () => {
    const env = createRelay();
    env.relay.forward({ id: 'lost', kind: 'image', index: 0 });
    await flush();
    env.setAccept(false);
    env.relay.forward({ id: 'lost', kind: 'image', index: 1 });
    env.relay.forward({ id: 'lost', kind: 'image', index: 2 });
    await flush();
    env.setAccept(true);
    env.relay.forward({ id: 'lost', kind: 'image', index: 3 });
    await flush();
    assert.deepEqual(env.delivered.map((m) => m.index), [0], 'the rest of the lost transfer is not sent even when the channel is back');
    assert.equal(env.logs.length, 1);
    assert.match(env.logs[0].message, /Dropped a image transfer/);
    env.relay.forward({ id: 'next', kind: 'text', index: 0 });
    await flush();
    assert.deepEqual(env.delivered.map((m) => m.id), ['lost', 'next']);
  });

  test('clear() drops everything queued and resets the transport', async () => {
    const env = createRelay();
    const gate = env.hold();
    env.relay.forward({ id: 'a', kind: 'text', index: 0 });
    await flush();
    env.relay.forward({ id: 'a', kind: 'text', index: 1 });
    env.relay.forward({ id: 'a', kind: 'text', index: 2 });
    env.relay.clear();
    assert.equal(env.resets(), 1);
    gate.hold = false;
    gate.waiting.shift()();
    await flush();
    env.relay.forward({ id: 'b', kind: 'text', index: 0 });
    await flush();
    assert.deepEqual(env.delivered.map((m) => `${m.id}${m.index}`), ['a0', 'b0']);
  });

  test('a throwing transport is contained', async () => {
    const relay = new ClipboardRelay({ transport: { send: () => { throw new Error('boom'); }, reset: () => {} } });
    relay.forward({ id: 'a', kind: 'text', index: 0 });
    relay.forward({ id: 'a', kind: 'text', index: 1 });
    await flush();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Paste gate
// ---------------------------------------------------------------------------------------------------------------------

describe('classifyClipboardShortcut', () => {
  const held = (...codes) => new Set(codes);

  test('Ctrl/Cmd+V and Shift+Insert are paste, Ctrl/Cmd+C and +X are copy and cut', () => {
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'KeyV' }, held('ControlLeft')), ClipboardShortcut.Paste);
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'KeyV' }, held('ControlRight')), ClipboardShortcut.Paste);
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'KeyV' }, held('MetaLeft')), ClipboardShortcut.Paste);
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'KeyV' }, held('MetaRight')), ClipboardShortcut.Paste);
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'Insert' }, held('ShiftLeft')), ClipboardShortcut.Paste);
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'Insert' }, held('ShiftRight')), ClipboardShortcut.Paste);
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'KeyC' }, held('ControlLeft')), ClipboardShortcut.Copy);
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'KeyX' }, held('MetaLeft')), ClipboardShortcut.Cut);
    assert.equal(classifyClipboardShortcut({ type: 'key_tap', code: 'KeyV' }, held('ControlLeft')), ClipboardShortcut.Paste);
  });

  test('plain keys and other combinations are not clipboard shortcuts', () => {
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'KeyV' }, held()), null);
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'KeyV' }, held('ShiftLeft')), null);
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'KeyV' }, held('AltLeft')), null);
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'Insert' }, held('ControlLeft')), null);
    assert.equal(classifyClipboardShortcut({ type: 'key_down', code: 'KeyA' }, held('ControlLeft')), null);
    assert.equal(classifyClipboardShortcut({ type: 'key_up', code: 'KeyV' }, held('ControlLeft')), null);
    assert.equal(classifyClipboardShortcut({ type: 'mouse_move', x: 0, y: 0 }, held('ControlLeft')), null);
    assert.equal(classifyClipboardShortcut({ type: 'text', text: 'v' }, held('ControlLeft')), null);
    assert.equal(classifyClipboardShortcut(null, held()), null);
  });
});

describe('PasteGate', () => {
  function createGate({ enabled = true, now } = {}) {
    const dispatched = [];
    const prepares = [];
    const logs = [];
    const state = { enabled };
    const gate = new PasteGate({
      dispatch: (event) => dispatched.push(event),
      prepare: (shortcut) => new Promise((resolve) => prepares.push({ shortcut, resolve })),
      isEnabled: () => state.enabled,
      log: (message, level) => logs.push({ message, level }),
      now
    });
    return { gate, dispatched, prepares, logs, state, types: () => dispatched.map((e) => `${e.type}:${e.code || e.button || ''}`) };
  }
  const down = (code) => ({ type: 'key_down', code });
  const up = (code) => ({ type: 'key_up', code });

  test('events without a clipboard shortcut pass straight through, synchronously and in order', () => {
    const env = createGate();
    for (const event of [{ type: 'mouse_move', x: 1, y: 2 }, down('KeyA'), up('KeyA'), down('ControlLeft'), down('KeyA'), up('KeyA'), up('ControlLeft')]) {
      env.gate.submit(event);
    }
    assert.equal(env.dispatched.length, 7);
    assert.equal(env.prepares.length, 0);
    assert.equal(env.gate.heldCount, 0);
  });

  test('holds the paste key and everything after it, then releases all of it in strict order', async () => {
    const env = createGate();
    env.gate.submit(down('ControlLeft'));
    assert.deepEqual(env.types(), ['key_down:ControlLeft'], 'the modifier itself is not held');
    env.gate.submit(down('KeyV'));
    env.gate.submit({ type: 'mouse_move', x: 0.5, y: 0.5 });
    env.gate.submit(up('KeyV'));
    env.gate.submit(down('KeyA'));
    env.gate.submit(up('ControlLeft'));
    assert.equal(env.prepares.length, 1);
    assert.equal(env.prepares[0].shortcut, 'paste');
    assert.deepEqual(env.types(), ['key_down:ControlLeft'], 'the paste and every later event wait');
    assert.equal(env.gate.heldCount, 5);

    env.prepares[0].resolve();
    await flush();
    assert.deepEqual(env.types(), ['key_down:ControlLeft', 'key_down:KeyV', 'mouse_move:', 'key_up:KeyV', 'key_down:KeyA', 'key_up:ControlLeft']);
    assert.equal(env.gate.heldCount, 0);
    env.gate.submit(down('KeyB'));
    assert.equal(env.dispatched.length, 7, 'afterwards events flow directly again');
  });

  test('nothing is dropped, duplicated or reordered, whatever is queued', async () => {
    const env = createGate();
    const events = [down('ControlLeft'), down('KeyV')];
    for (let index = 0; index < 50; index += 1) {
      events.push({ type: 'mouse_move', x: index / 100, y: index / 100 });
      events.push(index % 2 === 0 ? down(`Digit${index % 10}`) : up(`Digit${(index - 1) % 10}`));
    }
    events.push(up('KeyV'), up('ControlLeft'));
    events.forEach((event) => env.gate.submit(event));
    env.prepares[0].resolve();
    await flush();
    assert.deepEqual(env.dispatched, events);
    assert.equal(new Set(env.dispatched).size, events.length, 'no event object was delivered twice');
  });

  test('Shift+Insert, Meta+V, Ctrl+C and Ctrl+X hold as well', async () => {
    for (const [modifier, key, shortcut] of [['ShiftLeft', 'Insert', 'paste'], ['MetaLeft', 'KeyV', 'paste'], ['ControlLeft', 'KeyC', 'copy'], ['ControlRight', 'KeyX', 'cut']]) {
      const env = createGate();
      env.gate.submit(down(modifier));
      env.gate.submit(down(key));
      assert.equal(env.prepares.length, 1, `${modifier}+${key}`);
      assert.equal(env.prepares[0].shortcut, shortcut);
      assert.equal(env.dispatched.length, 1);
      env.prepares[0].resolve();
      await flush();
      assert.equal(env.dispatched.length, 2);
    }
  });

  test('a second paste shortcut queued behind the first syncs again before it is released', async () => {
    const env = createGate();
    env.gate.submit(down('ControlLeft'));
    env.gate.submit(down('KeyV'));
    env.gate.submit(up('KeyV'));
    env.gate.submit(down('KeyV'));
    env.gate.submit(up('KeyV'));
    env.prepares[0].resolve();
    await flush();
    assert.deepEqual(env.types(), ['key_down:ControlLeft', 'key_down:KeyV', 'key_up:KeyV'], 'stops again in front of the second paste');
    assert.equal(env.prepares.length, 2);
    env.prepares[1].resolve();
    await flush();
    assert.deepEqual(env.types(), ['key_down:ControlLeft', 'key_down:KeyV', 'key_up:KeyV', 'key_down:KeyV', 'key_up:KeyV']);
  });

  test('release_all is never delayed: it flushes the held events in order and goes out right behind them', async () => {
    const env = createGate();
    env.gate.submit(down('ControlLeft'));
    env.gate.submit(down('KeyV'));
    env.gate.submit({ type: 'mouse_move', x: 0.1, y: 0.1 });
    env.gate.submit({ type: 'release_all' });
    assert.deepEqual(env.types(), ['key_down:ControlLeft', 'key_down:KeyV', 'mouse_move:', 'release_all:'], 'synchronous, in order, release_all last');
    assert.equal(env.gate.heldCount, 0);

    env.prepares[0].resolve();
    await flush();
    assert.equal(env.dispatched.length, 4, 'the stale wait releases nothing a second time');

    env.gate.submit(down('KeyA'));
    assert.equal(env.dispatched.length, 5, 'and the gate is not stuck: later events go straight through');
  });

  test('release_all with nothing held goes straight through and forgets the held modifiers', () => {
    const env = createGate();
    env.gate.submit(down('ControlLeft'));
    env.gate.submit({ type: 'release_all' });
    env.gate.submit(down('KeyV'));
    assert.equal(env.prepares.length, 0, 'Ctrl was released, so V alone is no paste');
    assert.equal(env.dispatched.length, 3);
  });

  test('a stuck wait does not hold events that arrive after a flush (generation guard)', async () => {
    const env = createGate();
    env.gate.submit(down('ControlLeft'));
    env.gate.submit(down('KeyV'));
    env.gate.flush();
    assert.equal(env.dispatched.length, 2);
    env.gate.submit(up('KeyV'));
    env.gate.submit(down('KeyV'));
    assert.equal(env.prepares.length, 2, 'a new paste opens a new gate');
    env.prepares[0].resolve();
    await flush();
    assert.equal(env.dispatched.length, 3, 'the stale wait must not release the new gate early');
    env.prepares[1].resolve();
    await flush();
    assert.equal(env.dispatched.length, 4);
  });

  test('a disabled gate (auto-read off, session stopped) lets every event through untouched', () => {
    const env = createGate({ enabled: false });
    env.gate.submit(down('ControlLeft'));
    env.gate.submit(down('KeyV'));
    env.gate.submit(up('KeyV'));
    assert.equal(env.prepares.length, 0);
    assert.equal(env.dispatched.length, 3);
  });

  test('a prepare that rejects still releases the events', async () => {
    const dispatched = [];
    const gate = new PasteGate({ dispatch: (event) => dispatched.push(event), prepare: () => Promise.reject(new Error('sync failed')) });
    gate.submit(down('ControlLeft'));
    gate.submit(down('KeyV'));
    await flush();
    assert.equal(dispatched.length, 2);
  });

  test('a dispatch that throws does not lose the rest of the held events', async () => {
    const delivered = [];
    const logs = [];
    const gate = new PasteGate({
      dispatch: (event) => {
        if (event.code === 'KeyA') {
          throw new Error('transport down');
        }
        delivered.push(event);
      },
      prepare: () => Promise.resolve(),
      log: (message) => logs.push(message)
    });
    gate.submit(down('ControlLeft'));
    gate.submit(down('KeyV'));
    gate.submit(down('KeyA'));
    gate.submit(down('KeyB'));
    await flush();
    assert.deepEqual(delivered.map((event) => event.code), ['ControlLeft', 'KeyV', 'KeyB']);
    assert.equal(logs.length, 1);
  });

  test('auto-repeated key-downs of V do not open a new gate each time', async () => {
    let nowMs = 0;
    const env = createGate({ now: () => nowMs });
    env.gate.submit(down('ControlLeft'));
    env.gate.submit(down('KeyV'));
    env.prepares[0].resolve();
    await flush();
    for (let repeat = 0; repeat < 10; repeat += 1) {
      nowMs += 33;
      env.gate.submit(down('KeyV'));
    }
    assert.equal(env.prepares.length, 1, 'only the first press syncs');
    assert.equal(env.dispatched.length, 12);
    env.gate.submit(up('KeyV'));
    nowMs += 100;
    env.gate.submit(down('KeyV'));
    assert.equal(env.prepares.length, 2, 'a new press after releasing the key syncs again');
  });

  test('a held-key record that is older than the repeat window (a lost key-up) does not suppress the gate', async () => {
    let nowMs = 0;
    const env = createGate({ now: () => nowMs });
    env.gate.submit(down('ControlLeft'));
    env.gate.submit(down('KeyV'));
    env.prepares[0].resolve();
    await flush();
    nowMs += 5000;
    env.gate.submit(down('KeyV'));
    assert.equal(env.prepares.length, 2);
  });

  test('a flood of events behind a stuck gate is released instead of growing without bound', async () => {
    const env = createGate();
    env.gate.submit(down('ControlLeft'));
    env.gate.submit(down('KeyV'));
    for (let index = 0; index < 2100; index += 1) {
      env.gate.submit({ type: 'mouse_move', x: 0, y: 0 });
    }
    assert.equal(env.dispatched.length, 2102);
    assert.equal(env.gate.heldCount, 0);
  });

  test('works end to end with a real session: held until the clipboard is on the wire', async () => {
    const harness = createHarness({ gated: true });
    await harness.session.start();
    await flush();
    const order = [];
    const gate = new PasteGate({
      dispatch: (event) => order.push(`key:${event.type}:${event.code}`),
      prepare: (shortcut) => harness.session.prepareForPaste({ timeoutMs: shortcut === 'paste' ? ClipboardPasteTimeoutMs : ClipboardCopyTimeoutMs }),
      isEnabled: () => harness.session.canAutoRead()
    });
    const originalSend = harness.session.sendMessage;
    harness.session.sendMessage = (message) => {
      order.push(`clipboard:${message.index}`);
      return originalSend(message);
    };
    setLocalImage(harness.clipboard, createPngLikeBytes(2 * ClipboardChunkBytes, 55));
    gate.submit({ type: 'key_down', code: 'ControlLeft' });
    gate.submit({ type: 'key_down', code: 'KeyV' });
    gate.submit({ type: 'key_up', code: 'KeyV' });
    await flush();
    assert.deepEqual(order, ['key:key_down:ControlLeft', 'clipboard:0']);
    harness.releaseNext();
    await flush();
    harness.releaseNext();
    await flush();
    assert.deepEqual(order, ['key:key_down:ControlLeft', 'clipboard:0', 'clipboard:1', 'key:key_down:KeyV', 'key:key_up:KeyV']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Constants shared with the other components
// ---------------------------------------------------------------------------------------------------------------------

describe('shared protocol constants', () => {
  test('match the values every component must agree on', () => {
    assert.equal(ClipboardChunkBytes, 32768);
    assert.equal(ClipboardMaxTextBytes, 1048576);
    assert.equal(ClipboardMaxImageBytes, 8388608);
    assert.equal(ClipboardMaxChunks, 256);
    assert.equal(ClipboardTransferIdleMs, 15000);
    assert.equal(ClipboardMaxBase64Chars, 43692);
    assert.equal(ClipboardMessageType, 'clipboard');
    assert.equal(ClipboardSubscribeType, 'clipboard_subscribe');
    assert.equal(ClipboardKind.Text, 'text');
    assert.equal(ClipboardKind.Image, 'image');
    assert.equal(ClipboardTransferIdPattern.source, '^[A-Za-z0-9_-]{1,32}$');
    assert.equal(bytesToBase64(new Uint8Array(ClipboardChunkBytes)).length, ClipboardMaxBase64Chars);
    assert.equal(ClipboardMaxImageBytes / ClipboardChunkBytes, ClipboardMaxChunks);
  });
});
