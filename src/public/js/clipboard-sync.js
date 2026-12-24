/**
 * @file clipboard-sync.js
 * Clipboard sync during remote control (ADR-054, docs/architecture.md section 26).
 *
 * Used by the viewer page and the sender page:
 *   - wire protocol: chunked "clipboard" messages, base64, FNV-1a 64 content hash, strict validation, reassembly with limits;
 *   - transport helpers: one channel per transfer, DataChannel back-pressure, a relay queue for the sender page.
 * Used by the viewer page only:
 *   - capability detection, local clipboard read/write adapters, the sync session and the paste-shortcut gate.
 *
 * Every browser API is injected (see createClipboardEnvironment) and nothing touches the DOM at import time, so the module
 * runs unchanged under Node. Clipboard CONTENT is never logged: log lines carry kinds, sizes and transfer ids only.
 */

// ---------------------------------------------------------------------------------------------------------------------
// Protocol constants (section 26.1). The server relay and the native helper use the same numbers.
// ---------------------------------------------------------------------------------------------------------------------

export const ClipboardMessageType = 'clipboard';
export const ClipboardSubscribeType = 'clipboard_subscribe';
export const ClipboardKind = Object.freeze({ Text: 'text', Image: 'image' });
export const ClipboardMime = Object.freeze({ text: 'text/plain', image: 'image/png' });
export const ClipboardChunkBytes = 32768;
export const ClipboardMaxTextBytes = 1048576;
export const ClipboardMaxImageBytes = 8388608;
export const ClipboardMaxChunks = 256;
export const ClipboardMaxBase64Chars = 43692;
export const ClipboardTransferIdleMs = 15000;
export const ClipboardTransferIdPattern = /^[A-Za-z0-9_-]{1,32}$/;

export const ClipboardPollIntervalMs = 1000;
export const ClipboardPasteTimeoutMs = 4000;
export const ClipboardCopyTimeoutMs = 1500;
// The control DataChannel also carries keyboard and mouse events, so a clipboard transfer never queues more than this
// much ahead of them (input is delayed by at most this much data) and never overflows the browser's send buffer.
export const ClipboardBufferHighWaterBytes = 262144;

const ClipboardReadTimeoutMs = 15000;
const ClipboardDrainPollMs = 10;
const ClipboardDrainTimeoutMs = 10000;
const ClipboardFailedRetryBackoffMs = 3000;
const ClipboardGestureRetryGapMs = 400;
const ClipboardKeyRepeatWindowMs = 1200;
const ClipboardMaxHeldEvents = 2000;
const ClipboardCompletedIdMemory = 16;
const ClipboardAbandonedIdMemory = 16;
const ClipboardLogOnceLimit = 64;

/**
 * @param {string} kind
 * @returns {number} Largest payload (decoded bytes) of the kind, 0 for an unknown kind.
 */
export function getClipboardMaxBytes(kind) {
  if (kind === ClipboardKind.Text) {
    return ClipboardMaxTextBytes;
  }
  if (kind === ClipboardKind.Image) {
    return ClipboardMaxImageBytes;
  }
  return 0;
}

function isClipboardKind(kind) {
  return kind === ClipboardKind.Text || kind === ClipboardKind.Image;
}

function describeErrorName(error) {
  if (error && typeof error.name === 'string' && error.name) {
    return error.name;
  }
  return 'Error';
}

function noop() {}

// ---------------------------------------------------------------------------------------------------------------------
// Bytes, base64, hash
// ---------------------------------------------------------------------------------------------------------------------

/**
 * @param {*} value Uint8Array, any ArrayBuffer view or ArrayBuffer (also from another realm, e.g. jsdom).
 * @returns {Uint8Array|null}
 */
export function toUint8Array(value) {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
    return new Uint8Array(value);
  }
  return null;
}

const Base64Pattern = /^[A-Za-z0-9+/]*={0,2}$/;
// A multiple of 3 bytes encodes without padding, so padding can only appear at the very end of the last block.
const Base64EncodeBlockBytes = 24576;
// A multiple of 4 characters decodes independently of the next block.
const Base64DecodeBlockChars = 32768;
// String.fromCharCode.apply() fails for very long argument lists; slices of this size stay far below any engine limit.
const CharCodeSliceLength = 8192;

function binaryStringFromBytes(block) {
  if (block.length <= CharCodeSliceLength) {
    return String.fromCharCode.apply(null, block);
  }
  const pieces = [];
  for (let offset = 0; offset < block.length; offset += CharCodeSliceLength) {
    pieces.push(String.fromCharCode.apply(null, block.subarray(offset, offset + CharCodeSliceLength)));
  }
  return pieces.join('');
}

/**
 * Standard padded base64. Works block by block: no call-stack overflow and no quadratic string concatenation for
 * payloads of several MiB.
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  const view = toUint8Array(bytes);
  if (!view) {
    throw new TypeError('bytesToBase64 expects a Uint8Array or an ArrayBuffer.');
  }
  const parts = [];
  for (let offset = 0; offset < view.length; offset += Base64EncodeBlockBytes) {
    parts.push(btoa(binaryStringFromBytes(view.subarray(offset, offset + Base64EncodeBlockBytes))));
  }
  return parts.join('');
}

/**
 * Number of bytes a canonical padded base64 string decodes to (no whitespace, no data after the padding).
 * @param {string} text
 * @returns {number} -1 when the text is not canonical base64.
 */
export function base64DecodedLength(text) {
  if (typeof text !== 'string' || text.length % 4 !== 0 || !Base64Pattern.test(text)) {
    return -1;
  }
  if (text.length === 0) {
    return 0;
  }
  let padding = 0;
  if (text.endsWith('==')) {
    padding = 2;
  } else if (text.endsWith('=')) {
    padding = 1;
  }
  return (text.length / 4) * 3 - padding;
}

/**
 * @param {string} text Canonical padded base64.
 * @returns {Uint8Array|null} null when the text is not canonical base64.
 */
export function base64ToBytes(text) {
  const length = base64DecodedLength(text);
  if (length < 0) {
    return null;
  }
  const output = new Uint8Array(length);
  let written = 0;
  for (let offset = 0; offset < text.length; offset += Base64DecodeBlockChars) {
    const decoded = atob(text.slice(offset, offset + Base64DecodeBlockChars));
    for (let index = 0; index < decoded.length; index += 1) {
      output[written + index] = decoded.charCodeAt(index);
    }
    written += decoded.length;
  }
  return output;
}

function toHex32(value) {
  return value.toString(16).padStart(8, '0');
}

/**
 * FNV-1a 64-bit over raw bytes as 16 lowercase hex digits. The prime is 2^40 + 0x1b3, so the 64-bit product is computed
 * on two 32-bit halves with plain doubles (every intermediate stays below 2^53); no BigInt, no allocation per byte.
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {string}
 */
export function fnv1a64Hex(bytes) {
  const view = toUint8Array(bytes);
  if (!view) {
    throw new TypeError('fnv1a64Hex expects a Uint8Array or an ArrayBuffer.');
  }
  let high = 0xcbf29ce4;
  let low = 0x84222325;
  for (let index = 0; index < view.length; index += 1) {
    low = (low ^ view[index]) >>> 0;
    const lowProduct = low * 0x1b3;
    const carry = Math.floor(lowProduct / 4294967296);
    high = (high * 0x1b3 + carry + ((low << 8) >>> 0)) >>> 0;
    low = lowProduct >>> 0;
  }
  return toHex32(high) + toHex32(low);
}

// ---------------------------------------------------------------------------------------------------------------------
// Wire messages (section 26.1)
// ---------------------------------------------------------------------------------------------------------------------

let transferCounter = 0;

/**
 * Transfer id: time + counter + noise, 20 characters from [0-9a-z]. Unique per transfer from one sender.
 * @param {{ now?: Function, random?: Function }} [options]
 * @returns {string}
 */
export function createTransferId(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  transferCounter = (transferCounter + 1) % 1679616;
  let noise = '';
  while (noise.length < 8) {
    noise += Math.floor(random() * 36).toString(36);
  }
  const id = `${Math.floor(now()).toString(36)}${transferCounter.toString(36).padStart(4, '0')}${noise}`;
  return id.slice(0, 32);
}

/**
 * Checks the payload against the limits and describes the transfer that would carry it.
 * @param {string} kind ClipboardKind
 * @param {Uint8Array|ArrayBuffer} bytes
 * @param {{ id?: string, now?: Function, random?: Function }} [options]
 * @returns {{ id: string, kind: string, mime: string, size: number, total: number }|null} null for an empty, over-limit or unknown payload.
 */
export function planClipboardTransfer(kind, bytes, options = {}) {
  const view = toUint8Array(bytes);
  if (!view || !isClipboardKind(kind)) {
    return null;
  }
  const size = view.length;
  if (size < 1 || size > getClipboardMaxBytes(kind)) {
    return null;
  }
  const total = Math.ceil(size / ClipboardChunkBytes);
  if (total > ClipboardMaxChunks) {
    return null;
  }
  const id = typeof options.id === 'string' && ClipboardTransferIdPattern.test(options.id) ? options.id : createTransferId(options);
  return { id, kind, mime: ClipboardMime[kind], size, total };
}

/**
 * @param {{ id: string, kind: string, mime: string, size: number, total: number }} plan From planClipboardTransfer.
 * @param {Uint8Array|ArrayBuffer} bytes The whole payload.
 * @param {number} index 0-based chunk index.
 * @returns {Object} One wire message.
 */
export function buildClipboardMessage(plan, bytes, index) {
  const view = toUint8Array(bytes);
  const start = index * ClipboardChunkBytes;
  return {
    type: ClipboardMessageType,
    id: plan.id,
    kind: plan.kind,
    mime: plan.mime,
    index,
    total: plan.total,
    size: plan.size,
    data: bytesToBase64(view.subarray(start, Math.min(start + ClipboardChunkBytes, plan.size)))
  };
}

/**
 * @param {string} kind ClipboardKind
 * @param {Uint8Array|ArrayBuffer} bytes
 * @param {{ id?: string, now?: Function, random?: Function }} [options]
 * @returns {Object[]} The wire messages of one transfer; [] for an empty, over-limit or unknown payload.
 */
export function splitIntoClipboardMessages(kind, bytes, options = {}) {
  const plan = planClipboardTransfer(kind, bytes, options);
  if (!plan) {
    return [];
  }
  const messages = [];
  for (let index = 0; index < plan.total; index += 1) {
    messages.push(buildClipboardMessage(plan, bytes, index));
  }
  return messages;
}

/**
 * Strict validation shared with the server relay: shape, id, kind/mime pairing, integer ranges, size consistent with
 * total, canonical base64 of at most 43,692 characters that decodes to exactly the chunk's size (32 KiB for every chunk
 * but the last). Unknown fields are dropped.
 * @param {*} message
 * @returns {Object|null} A copy with only the known fields, or null when the message is not acceptable.
 */
export function sanitizeClipboardMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.type !== ClipboardMessageType) {
    return null;
  }
  const { id, kind, mime, index, total, size, data } = message;
  if (typeof id !== 'string' || !ClipboardTransferIdPattern.test(id)) {
    return null;
  }
  if (!isClipboardKind(kind) || ClipboardMime[kind] !== mime) {
    return null;
  }
  if (!Number.isInteger(index) || !Number.isInteger(total) || !Number.isInteger(size)) {
    return null;
  }
  if (total < 1 || total > ClipboardMaxChunks || index < 0 || index >= total) {
    return null;
  }
  if (size < 1 || size > getClipboardMaxBytes(kind)) {
    return null;
  }
  if (total * ClipboardChunkBytes < size || (total - 1) * ClipboardChunkBytes >= size) {
    return null;
  }
  if (typeof data !== 'string' || data.length > ClipboardMaxBase64Chars) {
    return null;
  }
  const expectedBytes = index < total - 1 ? ClipboardChunkBytes : size - (total - 1) * ClipboardChunkBytes;
  if (base64DecodedLength(data) !== expectedBytes) {
    return null;
  }
  return { type: ClipboardMessageType, id, kind, mime, index, total, size, data };
}

/**
 * @param {boolean} enabled
 * @returns {{ type: string, enabled: boolean }} Control-plane message: stream (or stop streaming) host clipboard changes.
 */
export function createSubscribeMessage(enabled) {
  return { type: ClipboardSubscribeType, enabled: Boolean(enabled) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reassembly
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Reassembles one transfer at a time. A chunk with a new id discards the unfinished older transfer, a transfer idle for
 * 15 s is discarded, chunks are accepted by index in any order and duplicates are ignored. Everything that violates the
 * limits is dropped silently.
 */
export class ClipboardAssembler {
  /**
   * @param {{ now?: Function, idleMs?: number }} [options] now: clock in ms (injected for tests).
   */
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.idleMs = Number.isFinite(options.idleMs) && options.idleMs > 0 ? options.idleMs : ClipboardTransferIdleMs;
    this.open = null;
    this.completedIds = [];
  }

  /**
   * @param {*} message A wire message, validated here.
   * @returns {{ kind: string, mime: string, bytes: Uint8Array }|null} The payload when this chunk completed a transfer.
   */
  accept(message) {
    const chunk = sanitizeClipboardMessage(message);
    if (!chunk) {
      return null;
    }
    const now = this.now();
    this.sweep(now);
    if (this.completedIds.includes(chunk.id)) {
      return null;
    }
    if (!this.open || this.open.id !== chunk.id) {
      this.open = {
        id: chunk.id,
        kind: chunk.kind,
        mime: chunk.mime,
        total: chunk.total,
        size: chunk.size,
        buffer: new Uint8Array(chunk.size),
        received: new Uint8Array(chunk.total),
        receivedCount: 0,
        lastChunkAt: now
      };
    } else if (this.open.kind !== chunk.kind || this.open.total !== chunk.total || this.open.size !== chunk.size) {
      this.open = null;
      return null;
    }

    const transfer = this.open;
    transfer.lastChunkAt = now;
    if (!transfer.received[chunk.index]) {
      const decoded = base64ToBytes(chunk.data);
      if (!decoded) {
        this.open = null;
        return null;
      }
      transfer.buffer.set(decoded, chunk.index * ClipboardChunkBytes);
      transfer.received[chunk.index] = 1;
      transfer.receivedCount += 1;
    }
    if (transfer.receivedCount < transfer.total) {
      return null;
    }

    this.open = null;
    this.completedIds.push(transfer.id);
    if (this.completedIds.length > ClipboardCompletedIdMemory) {
      this.completedIds.shift();
    }
    return { kind: transfer.kind, mime: transfer.mime, bytes: transfer.buffer };
  }

  /**
   * Discards the open transfer when it has been idle for too long.
   * @param {number} [now]
   * @returns {boolean} true when a transfer was discarded.
   */
  sweep(now = this.now()) {
    if (this.open && now - this.open.lastChunkAt >= this.idleMs) {
      this.open = null;
      return true;
    }
    return false;
  }

  /** @returns {boolean} Whether an unfinished transfer is being collected. */
  hasOpenTransfer() {
    this.sweep();
    return this.open !== null;
  }

  discard() {
    this.open = null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Capability detection (section 26.6)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * @param {string} userAgent
 * @param {{ brands?: Array<{ brand: string }> }} [userAgentData]
 * @returns {'chromium'|'firefox'|'safari'|'unknown'}
 */
export function detectBrowserFamily(userAgent, userAgentData) {
  const ua = typeof userAgent === 'string' ? userAgent : '';
  if (/Firefox\/|FxiOS\//.test(ua)) {
    return 'firefox';
  }
  // Every browser on iOS is WebKit underneath, whatever its name says.
  if (/\b(iPhone|iPad|iPod)\b/.test(ua)) {
    return 'safari';
  }
  if (/Edg\/|EdgA\/|OPR\/|Chrome\/|Chromium\//.test(ua)) {
    return 'chromium';
  }
  if (/Safari\/|AppleWebKit\//.test(ua)) {
    return 'safari';
  }
  const brands = userAgentData && Array.isArray(userAgentData.brands) ? userAgentData.brands : [];
  if (brands.some((entry) => entry && /Chromium|Google Chrome|Microsoft Edge/.test(String(entry.brand)))) {
    return 'chromium';
  }
  return 'unknown';
}

/**
 * Phones and tablets show a paste prompt on every programmatic clipboard read, like Firefox and Safari do.
 * @param {Object} environment
 * @returns {boolean}
 */
export function isTouchPrimaryDevice(environment) {
  const navigatorObject = environment.navigatorObject || {};
  if (navigatorObject.userAgentData && navigatorObject.userAgentData.mobile === true) {
    return true;
  }
  if (typeof navigatorObject.userAgent === 'string' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigatorObject.userAgent)) {
    return true;
  }
  if (typeof environment.matchMedia === 'function') {
    try {
      const query = environment.matchMedia('(pointer: coarse)');
      return Boolean(query && query.matches);
    } catch {
      return false;
    }
  }
  return false;
}

const AutoReadReasonText = Object.freeze({
  'insecure-context': 'this page is not a secure context (open it over https:// or http://localhost for full clipboard sync)',
  'no-clipboard-api': 'this browser has no asynchronous clipboard API',
  'touch-device': 'touch devices ask for permission on every clipboard read',
  firefox: 'Firefox asks for permission on every clipboard read',
  safari: 'Safari asks for permission on every clipboard read',
  'permission-unsupported': 'this browser cannot grant silent clipboard reads',
  'permission-denied': 'clipboard read permission is denied for this site',
  'detection-failed': 'clipboard capabilities could not be determined',
  'read-blocked': 'the browser refused a clipboard read'
});

/**
 * @param {string} reason A reason from detectClipboardCapabilities().autoReadReason.
 * @returns {string}
 */
export function describeAutoReadReason(reason) {
  return AutoReadReasonText[reason] || 'automatic clipboard reads are not available here';
}

/**
 * Works out what this browser allows. Automatic reads need a secure context, the async clipboard API and a browser that
 * grants silent reads after one permission: Chromium, where navigator.permissions.query({ name: 'clipboard-read' })
 * resolves to "granted" or "prompt". Firefox, Safari and touch-primary devices prompt on every read, so they only receive.
 * @param {Object} environment See createClipboardEnvironment.
 * @returns {Promise<{ secureContext: boolean, hasClipboardApi: boolean, touchPrimary: boolean, browser: string, permissionState: string, autoRead: boolean, autoReadReason: string, permissionStatus: Object|null }>}
 */
export async function detectClipboardCapabilities(environment) {
  const navigatorObject = environment.navigatorObject || {};
  const clipboard = environment.clipboard;
  const capabilities = {
    secureContext: environment.isSecureContext === true,
    hasClipboardApi: Boolean(clipboard) && (typeof clipboard.readText === 'function' || typeof clipboard.read === 'function'),
    touchPrimary: isTouchPrimaryDevice(environment),
    browser: detectBrowserFamily(navigatorObject.userAgent, navigatorObject.userAgentData),
    permissionState: 'unsupported',
    autoRead: false,
    autoReadReason: '',
    permissionStatus: null
  };

  if (!capabilities.secureContext) {
    capabilities.autoReadReason = 'insecure-context';
    return capabilities;
  }
  if (!capabilities.hasClipboardApi) {
    capabilities.autoReadReason = 'no-clipboard-api';
    return capabilities;
  }
  if (capabilities.touchPrimary) {
    capabilities.autoReadReason = 'touch-device';
    return capabilities;
  }
  if (capabilities.browser === 'firefox' || capabilities.browser === 'safari') {
    capabilities.autoReadReason = capabilities.browser;
    return capabilities;
  }
  const permissions = navigatorObject.permissions;
  if (!permissions || typeof permissions.query !== 'function') {
    capabilities.autoReadReason = 'permission-unsupported';
    return capabilities;
  }
  try {
    const status = await permissions.query({ name: 'clipboard-read' });
    capabilities.permissionStatus = status || null;
    capabilities.permissionState = status && typeof status.state === 'string' ? status.state : 'unsupported';
  } catch {
    // Firefox and Safari reject the unknown permission name; that is exactly the "no silent reads" signal.
    capabilities.autoReadReason = 'permission-unsupported';
    return capabilities;
  }
  if (capabilities.permissionState === 'granted' || capabilities.permissionState === 'prompt') {
    capabilities.autoRead = true;
    return capabilities;
  }
  capabilities.autoReadReason = capabilities.permissionState === 'denied' ? 'permission-denied' : 'permission-unsupported';
  return capabilities;
}

// ---------------------------------------------------------------------------------------------------------------------
// Local clipboard adapters
// ---------------------------------------------------------------------------------------------------------------------

function failureFromError(error, defaultReason = 'error') {
  const errorName = describeErrorName(error);
  const notAllowed = errorName === 'NotAllowedError' || errorName === 'SecurityError';
  return { ok: false, reason: notAllowed ? 'not-allowed' : defaultReason, errorName, notAllowed, retryable: notAllowed };
}

function readResultFromBytes(kind, bytes) {
  if (bytes.length === 0) {
    return null;
  }
  if (bytes.length > getClipboardMaxBytes(kind)) {
    return { ok: true, empty: false, tooLarge: true, kind, bytes: null, size: bytes.length };
  }
  return { ok: true, empty: false, tooLarge: false, kind, bytes, size: bytes.length };
}

async function readBlobBytes(blob) {
  return toUint8Array(await blob.arrayBuffer());
}

async function pickClipboardPayload(items) {
  const list = Array.isArray(items) ? items : Array.from(items || []);
  // Text wins over an image when the clipboard holds both (the helper applies the same rule on the host).
  for (const item of list) {
    if (item && Array.isArray(item.types) && item.types.includes('text/plain')) {
      const result = readResultFromBytes(ClipboardKind.Text, await readBlobBytes(await item.getType('text/plain')));
      if (result) {
        return result;
      }
    }
  }
  for (const item of list) {
    if (item && Array.isArray(item.types) && item.types.includes('image/png')) {
      const result = readResultFromBytes(ClipboardKind.Image, await readBlobBytes(await item.getType('image/png')));
      if (result) {
        return result;
      }
    }
  }
  return null;
}

/**
 * Reads this PC's clipboard: text (preferred) or a PNG image. Every failure becomes a result object, nothing throws.
 * @param {Object} environment See createClipboardEnvironment.
 * @returns {Promise<{ ok: boolean, empty?: boolean, tooLarge?: boolean, kind?: string, bytes?: Uint8Array|null, size?: number, reason?: string, errorName?: string, notAllowed?: boolean, retryable?: boolean }>}
 */
export async function readLocalClipboard(environment) {
  const clipboard = environment.clipboard;
  if (!clipboard || (typeof clipboard.read !== 'function' && typeof clipboard.readText !== 'function')) {
    return { ok: false, reason: 'unsupported', errorName: 'NotSupported', notAllowed: false, retryable: false };
  }
  try {
    if (typeof clipboard.read === 'function') {
      try {
        const picked = await pickClipboardPayload(await clipboard.read());
        if (picked) {
          return picked;
        }
      } catch (error) {
        const failure = failureFromError(error);
        if (failure.notAllowed || typeof clipboard.readText !== 'function') {
          return failure;
        }
        // Other errors (e.g. "no valid data on the clipboard") are answered by the plain text read below.
      }
    }
    if (typeof clipboard.readText === 'function') {
      const text = await clipboard.readText();
      const encoded = new (environment.TextEncoderCtor || TextEncoder)().encode(typeof text === 'string' ? text : '');
      return readResultFromBytes(ClipboardKind.Text, encoded) || { ok: true, empty: true, tooLarge: false, kind: null, bytes: null, size: 0 };
    }
    return { ok: true, empty: true, tooLarge: false, kind: null, bytes: null, size: 0 };
  } catch (error) {
    return failureFromError(error);
  }
}

function copyTextWithHiddenTextarea(documentObject, text) {
  if (!documentObject || typeof documentObject.createElement !== 'function' || !documentObject.body || typeof documentObject.execCommand !== 'function') {
    return false;
  }
  const previousFocus = documentObject.activeElement;
  let textarea = null;
  let copied = false;
  try {
    textarea = documentObject.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.setAttribute('aria-hidden', 'true');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '0';
    textarea.style.width = '2em';
    textarea.style.height = '2em';
    textarea.style.padding = '0';
    textarea.style.border = 'none';
    textarea.style.outline = 'none';
    textarea.style.boxShadow = 'none';
    textarea.style.background = 'transparent';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    documentObject.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    copied = Boolean(documentObject.execCommand('copy'));
  } catch {
    copied = false;
  } finally {
    if (textarea && textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
    if (previousFocus && typeof previousFocus.focus === 'function') {
      try {
        previousFocus.focus();
      } catch {
        // Focus restore is cosmetic.
      }
    }
  }
  return copied;
}

/**
 * Writes host content to this PC's clipboard. Text goes through the async clipboard API and falls back to a hidden
 * textarea plus execCommand('copy') (the only way on plain http://<LAN IP>, where it needs a user gesture); images need
 * ClipboardItem. Every failure becomes a result object; "retryable" means a later focus or user gesture may succeed.
 * @param {Object} environment See createClipboardEnvironment.
 * @param {string} kind ClipboardKind
 * @param {Uint8Array} bytes
 * @returns {Promise<{ ok: boolean, method?: string, reason?: string, errorName?: string, notAllowed?: boolean, retryable?: boolean }>}
 */
export async function writeLocalClipboard(environment, kind, bytes) {
  const clipboard = environment.clipboard;
  const view = toUint8Array(bytes);
  if (!view || !isClipboardKind(kind)) {
    return { ok: false, reason: 'invalid-payload', errorName: 'TypeError', notAllowed: false, retryable: false };
  }
  if (kind === ClipboardKind.Text) {
    const Decoder = environment.TextDecoderCtor || TextDecoder;
    const text = new Decoder('utf-8').decode(view);
    let apiFailure = null;
    if (clipboard && typeof clipboard.writeText === 'function') {
      try {
        await clipboard.writeText(text);
        return { ok: true, method: 'clipboard-api' };
      } catch (error) {
        apiFailure = failureFromError(error);
      }
    }
    if (copyTextWithHiddenTextarea(environment.documentObject, text)) {
      return { ok: true, method: 'exec-command' };
    }
    if (apiFailure) {
      return apiFailure;
    }
    // No async clipboard API (plain http) and the textarea copy was refused: it needs a user gesture, so retry on the next one.
    return { ok: false, reason: 'not-allowed', errorName: 'NotAllowedError', notAllowed: true, retryable: true };
  }
  const BlobCtor = environment.BlobCtor || (typeof Blob !== 'undefined' ? Blob : null);
  if (!clipboard || typeof clipboard.write !== 'function' || !environment.ClipboardItem || !BlobCtor) {
    return { ok: false, reason: 'unsupported', errorName: 'NotSupported', notAllowed: false, retryable: false };
  }
  try {
    const blob = new BlobCtor([view], { type: ClipboardMime.image });
    await clipboard.write([new environment.ClipboardItem({ [ClipboardMime.image]: blob })]);
    return { ok: true, method: 'clipboard-api' };
  } catch (error) {
    return failureFromError(error);
  }
}

/**
 * Builds the environment object every browser-facing part of this module works with.
 * @param {Window} windowObject
 * @returns {Object}
 */
export function createClipboardEnvironment(windowObject) {
  const navigatorObject = windowObject.navigator;
  return {
    windowObject,
    documentObject: windowObject.document,
    navigatorObject,
    isSecureContext: windowObject.isSecureContext === true,
    matchMedia: typeof windowObject.matchMedia === 'function' ? (query) => windowObject.matchMedia(query) : null,
    clipboard: navigatorObject ? navigatorObject.clipboard : undefined,
    ClipboardItem: windowObject.ClipboardItem,
    BlobCtor: windowObject.Blob,
    TextEncoderCtor: windowObject.TextEncoder,
    TextDecoderCtor: windowObject.TextDecoder,
    now: () => Date.now(),
    setTimeout: (callback, delayMs) => windowObject.setTimeout(callback, delayMs),
    clearTimeout: (handle) => windowObject.clearTimeout(handle),
    setInterval: (callback, delayMs) => windowObject.setInterval(callback, delayMs),
    clearInterval: (handle) => windowObject.clearInterval(handle)
  };
}

function sameTextIgnoringLineEndings(firstBytes, secondBytes, environment) {
  const Decoder = environment.TextDecoderCtor || TextDecoder;
  const decode = (bytes) => new Decoder('utf-8').decode(bytes).replace(/\r\n?/g, '\n');
  return decode(firstBytes) === decode(secondBytes);
}

// ---------------------------------------------------------------------------------------------------------------------
// Transport helpers
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Sends the chunks of a transfer over one channel. The channel is chosen with the first chunk of a transfer (routes are
 * tried in order) and never changes mid-transfer, because a transfer must not be split across channels. Before a chunk
 * goes out on a route that reports its buffered bytes, waits until the buffer is below the high-water mark.
 * @param {Object} options
 * @param {Array<{ name: string, isAvailable: Function, send: Function, getBufferedAmount?: Function }>} options.routes
 * @param {Function} [options.sleep] (ms) => Promise
 * @param {Function} [options.now]
 * @param {number} [options.highWaterBytes]
 * @param {number} [options.drainTimeoutMs]
 * @returns {{ send: Function, reset: Function }} send(message) resolves to true when the chunk was handed to a channel.
 */
export function createClipboardTransport(options) {
  const routes = options.routes;
  const sleep = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const highWaterBytes = Number.isFinite(options.highWaterBytes) ? options.highWaterBytes : ClipboardBufferHighWaterBytes;
  const drainTimeoutMs = Number.isFinite(options.drainTimeoutMs) ? options.drainTimeoutMs : ClipboardDrainTimeoutMs;
  let pinnedId = null;
  let pinnedRoute = null;

  async function waitForDrain(route) {
    if (typeof route.getBufferedAmount !== 'function') {
      return true;
    }
    const deadline = now() + drainTimeoutMs;
    while (route.getBufferedAmount() > highWaterBytes) {
      if (now() >= deadline) {
        return false;
      }
      await sleep(ClipboardDrainPollMs);
    }
    return true;
  }

  return {
    async send(message) {
      let route = null;
      if (pinnedRoute && pinnedId === message.id) {
        route = pinnedRoute;
        if (!route.isAvailable()) {
          return false;
        }
      } else {
        route = routes.find((candidate) => candidate.isAvailable()) || null;
        if (!route) {
          return false;
        }
        pinnedId = message.id;
        pinnedRoute = route;
      }
      if (!(await waitForDrain(route)) || !route.isAvailable()) {
        return false;
      }
      return route.send(message) === true;
    },
    reset() {
      pinnedId = null;
      pinnedRoute = null;
    }
  };
}

/**
 * Sender page: forwards validated chunks from the helper to the controller one at a time, in order, with the transport's
 * back-pressure. A chunk of a newer transfer discards what is still queued of an older one (the receiver would drop the
 * unfinished transfer anyway) and a transfer whose channel is lost is abandoned as a whole.
 */
export class ClipboardRelay {
  /**
   * @param {{ transport: { send: Function, reset: Function }, log?: Function }} options
   */
  constructor(options) {
    this.transport = options.transport;
    this.logSink = typeof options.log === 'function' ? options.log : null;
    this.tail = Promise.resolve();
    this.generation = 0;
    this.latestId = null;
    this.abandonedIds = [];
  }

  /**
   * @param {Object} message A message already accepted by sanitizeClipboardMessage.
   */
  forward(message) {
    this.latestId = message.id;
    const generation = this.generation;
    this.tail = this.tail.then(async () => {
      if (generation !== this.generation || message.id !== this.latestId || this.abandonedIds.includes(message.id)) {
        return;
      }
      let delivered = false;
      try {
        delivered = await this.transport.send(message);
      } catch {
        delivered = false;
      }
      if (!delivered && generation === this.generation) {
        this.abandonedIds.push(message.id);
        if (this.abandonedIds.length > ClipboardAbandonedIdMemory) {
          this.abandonedIds.shift();
        }
        if (this.logSink) {
          this.logSink(`[CLIPBOARD] Dropped a ${message.kind} transfer from the host (id ${message.id}): no channel to the controller.`, 'WARN');
        }
      }
    }).catch(noop);
  }

  /** Forget everything queued (the controller changed or left). */
  clear() {
    this.generation += 1;
    this.latestId = null;
    this.abandonedIds = [];
    this.transport.reset();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Paste-shortcut gate (section 26.6)
// ---------------------------------------------------------------------------------------------------------------------

export const ClipboardShortcut = Object.freeze({ Paste: 'paste', Copy: 'copy', Cut: 'cut' });

const CommandKeyCodes = ['ControlLeft', 'ControlRight', 'MetaLeft', 'MetaRight'];
const ShiftKeyCodes = ['ShiftLeft', 'ShiftRight'];

/**
 * @param {Object} event A control input event ({ type, code }).
 * @param {{ has: Function }} heldKeys Keys the host currently sees as held (a Set or a Map keyed by code).
 * @returns {string|null} ClipboardShortcut when the key-down is Ctrl/Cmd+V or Shift+Insert (paste), Ctrl/Cmd+C or Ctrl/Cmd+X.
 */
export function classifyClipboardShortcut(event, heldKeys) {
  if (!event || (event.type !== 'key_down' && event.type !== 'key_tap') || typeof event.code !== 'string') {
    return null;
  }
  const commandHeld = CommandKeyCodes.some((code) => heldKeys.has(code));
  if (event.code === 'KeyV' && commandHeld) {
    return ClipboardShortcut.Paste;
  }
  if (event.code === 'Insert' && ShiftKeyCodes.some((code) => heldKeys.has(code))) {
    return ClipboardShortcut.Paste;
  }
  if (event.code === 'KeyC' && commandHeld) {
    return ClipboardShortcut.Copy;
  }
  if (event.code === 'KeyX' && commandHeld) {
    return ClipboardShortcut.Cut;
  }
  return null;
}

/**
 * Holds a clipboard shortcut and every event after it, in strict order, until the local clipboard has been synced, then
 * releases them in the same order. Nothing is dropped, duplicated or reordered. "release_all" never waits: it flushes the
 * held events in order and goes out right behind them, so no key stays pressed on the host.
 */
export class PasteGate {
  /**
   * @param {Object} options
   * @param {Function} options.dispatch (event) => void, the real transport.
   * @param {Function} options.prepare (shortcut) => Promise<void>; must resolve (a rejection is treated as "done").
   * @param {Function} [options.isEnabled] () => boolean, false lets everything through untouched.
   * @param {Function} [options.log]
   * @param {Function} [options.now]
   */
  constructor(options) {
    this.dispatch = options.dispatch;
    this.prepare = options.prepare;
    this.isEnabled = typeof options.isEnabled === 'function' ? options.isEnabled : () => true;
    this.logSink = typeof options.log === 'function' ? options.log : null;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.heldKeys = new Map();
    this.queue = [];
    this.generation = 0;
  }

  /** @returns {number} How many events are being held right now. */
  get heldCount() {
    return this.queue.length;
  }

  /**
   * @param {Object} event
   */
  submit(event) {
    const shortcut = this.isEnabled() && !this.isKeyRepeat(event) ? classifyClipboardShortcut(event, this.heldKeys) : null;
    this.trackKeys(event);
    if (event && event.type === 'release_all') {
      this.flush();
      this.deliver(event);
      return;
    }
    if (this.queue.length > 0) {
      this.queue.push({ event, shortcut, prepared: false });
      if (this.queue.length > ClipboardMaxHeldEvents) {
        this.flush();
      }
      return;
    }
    if (shortcut) {
      this.queue.push({ event, shortcut, prepared: false });
      this.drain();
      return;
    }
    this.deliver(event);
  }

  /** Releases every held event right now, in order, and stops waiting. */
  flush() {
    this.generation += 1;
    const held = this.queue.splice(0, this.queue.length);
    for (const entry of held) {
      this.deliver(entry.event);
    }
  }

  isKeyRepeat(event) {
    if (!event || event.type !== 'key_down' || typeof event.code !== 'string') {
      return false;
    }
    const lastDownAt = this.heldKeys.get(event.code);
    return lastDownAt !== undefined && this.now() - lastDownAt < ClipboardKeyRepeatWindowMs;
  }

  trackKeys(event) {
    if (!event) {
      return;
    }
    if (event.type === 'release_all') {
      this.heldKeys.clear();
    } else if (event.type === 'key_down' && typeof event.code === 'string') {
      this.heldKeys.set(event.code, this.now());
    } else if (event.type === 'key_up' && typeof event.code === 'string') {
      this.heldKeys.delete(event.code);
    }
  }

  async drain() {
    this.generation += 1;
    const generation = this.generation;
    while (generation === this.generation && this.queue.length > 0) {
      const entry = this.queue[0];
      if (entry.shortcut && !entry.prepared) {
        entry.prepared = true;
        try {
          await this.prepare(entry.shortcut);
        } catch (error) {
          this.log(`[CLIPBOARD] Syncing before a ${entry.shortcut} shortcut failed (${describeErrorName(error)}); the key is sent anyway.`, 'WARN');
        }
        if (generation !== this.generation) {
          // A flush already released everything in order while this loop was waiting.
          return;
        }
        if (this.queue[0] !== entry) {
          continue;
        }
      }
      this.queue.shift();
      this.deliver(entry.event);
    }
  }

  deliver(event) {
    try {
      this.dispatch(event);
    } catch (error) {
      this.log(`[CLIPBOARD] Sending a held control event failed (${describeErrorName(error)}).`, 'WARN');
    }
  }

  log(message, level) {
    if (this.logSink) {
      this.logSink(message, level);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Viewer session
// ---------------------------------------------------------------------------------------------------------------------

const SessionState = Object.freeze({ Idle: 'idle', Running: 'running', Stopped: 'stopped' });

/**
 * Viewer-side clipboard sync while this page holds the control lease. One session per lease: create it when control is
 * acquired, call start(), and stop() it when control ends (a stopped session never does anything again).
 *
 * Local -> host: the local clipboard is read (text preferred over a PNG image) when control starts, on window focus, on
 * visibilitychange, once a second while the page is focused, and before a clipboard shortcut (prepareForPaste). A change
 * (hash differs from what was last sent or written) is split into chunks and handed to sendMessage; there is never more
 * than one upload at a time and a newer change replaces a queued one.
 * Host -> local: chunks are reassembled and written to the clipboard; the newest item waits for the next focus while
 * the page is in the background. Hashes of what was written (and read back) stop it from being sent back.
 */
export class ClipboardSyncSession {
  /**
   * @param {Object} options
   * @param {Object} options.environment See createClipboardEnvironment.
   * @param {Function} options.sendMessage (message) => boolean | Promise<boolean>; false means the chunk could not be sent.
   * @param {Function} [options.log] (message, level) => void
   * @param {number} [options.pollIntervalMs]
   * @param {Function} [options.readClipboard] Override of readLocalClipboard(environment).
   * @param {Function} [options.writeClipboard] Override of writeLocalClipboard(environment, kind, bytes).
   * @param {Function} [options.detectCapabilities] Override of detectClipboardCapabilities(environment).
   */
  constructor(options) {
    const settings = options || {};
    if (!settings.environment || typeof settings.sendMessage !== 'function') {
      throw new TypeError('ClipboardSyncSession needs an environment and a sendMessage function.');
    }
    this.environment = settings.environment;
    this.sendMessage = settings.sendMessage;
    this.logSink = typeof settings.log === 'function' ? settings.log : null;
    this.pollIntervalMs = Number.isFinite(settings.pollIntervalMs) && settings.pollIntervalMs > 0 ? settings.pollIntervalMs : ClipboardPollIntervalMs;
    this.readClipboard = typeof settings.readClipboard === 'function' ? settings.readClipboard : readLocalClipboard;
    this.writeClipboard = typeof settings.writeClipboard === 'function' ? settings.writeClipboard : writeLocalClipboard;
    this.detectCapabilities = typeof settings.detectCapabilities === 'function' ? settings.detectCapabilities : detectClipboardCapabilities;

    this.state = SessionState.Idle;
    this.capabilities = null;
    this.autoReadAllowed = false;
    this.lastSentHash = null;
    this.lastWrittenHash = null;
    this.echoHashes = new Set();
    this.pendingWrite = null;
    this.assembler = new ClipboardAssembler({ now: () => this.environment.now() });
    this.syncTail = Promise.resolve();
    this.queuedSync = null;
    this.activeSyncs = 0;
    this.upload = null;
    this.queuedUpload = null;
    this.idleWaiters = [];
    this.pasteWaiters = new Set();
    this.writeChain = Promise.resolve();
    this.pollHandle = null;
    this.loggedKeys = new Set();
    this.failedHash = null;
    this.failedAt = 0;
    this.lastGestureRetryAt = -Infinity;
    this.initialization = Promise.resolve();

    this.onWindowFocus = () => {
      this.handleActivated('focus').catch(noop);
    };
    this.onVisibilityChange = () => {
      const documentObject = this.environment.documentObject;
      if (documentObject && documentObject.visibilityState === 'visible') {
        this.handleActivated('visibility').catch(noop);
      }
    };
    this.onPollTick = () => {
      this.handlePollTick();
    };
    this.onUserGesture = () => {
      this.handleUserGesture();
    };
  }

  /** @returns {boolean} */
  isRunning() {
    return this.state === SessionState.Running;
  }

  /** @returns {boolean} True while reading this PC's clipboard automatically is possible (and allowed) right now. */
  canAutoRead() {
    return this.isRunning() && this.autoReadAllowed;
  }

  /** @returns {boolean} The page can touch the clipboard now: visible and focused. */
  isPageActive() {
    const documentObject = this.environment.documentObject;
    if (!documentObject) {
      return true;
    }
    const visible = documentObject.visibilityState === undefined || documentObject.visibilityState === 'visible';
    const focused = typeof documentObject.hasFocus === 'function' ? documentObject.hasFocus() : true;
    return visible && focused;
  }

  /**
   * Starts listening (focus, visibilitychange, a poll timer, user gestures) and probes the browser's capabilities; when
   * automatic reads are possible the local clipboard is read once and sent if it is not empty.
   * @returns {Promise<void>} Resolves when the capability probe and the first comparison are done (not when the upload is).
   */
  start() {
    if (this.state !== SessionState.Idle) {
      return this.initialization;
    }
    this.state = SessionState.Running;
    const environment = this.environment;
    if (environment.windowObject) {
      environment.windowObject.addEventListener('focus', this.onWindowFocus);
      environment.windowObject.addEventListener('keydown', this.onUserGesture, true);
      environment.windowObject.addEventListener('pointerdown', this.onUserGesture, true);
    }
    if (environment.documentObject) {
      environment.documentObject.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.pollHandle = environment.setInterval(this.onPollTick, this.pollIntervalMs);
    this.initialization = this.initialize().catch((error) => {
      this.log(`[CLIPBOARD] Starting clipboard sync failed (${describeErrorName(error)}).`, 'WARN');
    });
    return this.initialization;
  }

  /** Ends the session: every trigger, timer and pending operation becomes inert and nothing is ever sent or written again. */
  stop() {
    if (this.state === SessionState.Stopped) {
      return;
    }
    this.state = SessionState.Stopped;
    const environment = this.environment;
    if (environment.windowObject) {
      environment.windowObject.removeEventListener('focus', this.onWindowFocus);
      environment.windowObject.removeEventListener('keydown', this.onUserGesture, true);
      environment.windowObject.removeEventListener('pointerdown', this.onUserGesture, true);
    }
    if (environment.documentObject) {
      environment.documentObject.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (this.pollHandle !== null) {
      environment.clearInterval(this.pollHandle);
      this.pollHandle = null;
    }
    this.pendingWrite = null;
    this.assembler.discard();
    this.cancelOutbound();
    for (const finish of Array.from(this.pasteWaiters)) {
      finish();
    }
    this.pasteWaiters.clear();
    const idleWaiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of idleWaiters) {
      resolve();
    }
  }

  /**
   * One chunk of a host clipboard transfer (from the DataChannel or from the clipboard:sync socket event).
   * @param {*} message
   * @returns {Promise<string>} What happened: inactive, invalid, partial, pending, written, blocked or failed.
   */
  async onRemoteMessage(message) {
    if (!this.isRunning()) {
      return 'inactive';
    }
    let item = null;
    try {
      item = this.assembler.accept(message);
    } catch (error) {
      this.logOnce(`assemble-${describeErrorName(error)}`, `[CLIPBOARD] A clipboard chunk from the host could not be processed (${describeErrorName(error)}).`, 'WARN');
      return 'invalid';
    }
    if (!item) {
      return 'partial';
    }
    const entry = { kind: item.kind, mime: item.mime, bytes: item.bytes, hash: fnv1a64Hex(item.bytes), waitingFor: null };
    this.log(`[CLIPBOARD] Received ${item.kind} from the host (${item.bytes.length} bytes).`, 'INFO');
    if (!this.isPageActive()) {
      // Only the newest item is kept; it is written on the next focus.
      entry.waitingFor = 'focus';
      this.pendingWrite = entry;
      return 'pending';
    }
    this.pendingWrite = null;
    return this.writeRemote(entry);
  }

  /**
   * Reads the local clipboard now and sends it when it changed.
   * @param {string} [reason] Why (for diagnostics): start, focus, visibility, poll, paste, ...
   * @returns {Promise<{ status: string, hash?: string }>} status: sent, unchanged, empty, disabled, unfocused, unreadable,
   *   too-large, backoff, inactive, or aborted / superseded / failed when the upload did not finish.
   */
  async syncLocalNow(reason = 'manual') {
    const outcome = await this.requestSync(reason);
    if (outcome.status === 'queued') {
      const finished = await outcome.done;
      return { status: finished.status, hash: outcome.hash };
    }
    return outcome;
  }

  /**
   * Called before a clipboard shortcut is forwarded to the host: makes sure the host will see the current local
   * clipboard. Resolves when the local clipboard was compared and, if it changed, the last chunk was handed to the
   * transport, or when the timeout elapsed. Never rejects.
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<void>}
   */
  prepareForPaste(options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0 ? options.timeoutMs : ClipboardPasteTimeoutMs;
    return new Promise((resolve) => {
      if (!this.canAutoRead()) {
        resolve();
        return;
      }
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== null) {
          this.environment.clearTimeout(timer);
        }
        this.pasteWaiters.delete(finish);
        resolve();
      };
      this.pasteWaiters.add(finish);
      timer = this.environment.setTimeout(finish, timeoutMs);
      let work = null;
      try {
        work = this.syncLocalNow('paste').then(() => this.whenOutboundIdle());
      } catch {
        finish();
        return;
      }
      work.then(finish, finish);
    });
  }

  /** @returns {Promise<void>} Resolves when no upload is running or queued. */
  whenOutboundIdle() {
    if (this.state === SessionState.Stopped || (this.upload === null && this.queuedUpload === null)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /** A click or key press: the only moment some browsers allow a clipboard write that was refused earlier. */
  handleUserGesture() {
    const entry = this.pendingWrite;
    if (!entry || !this.isRunning()) {
      return;
    }
    const now = this.environment.now();
    if (now - this.lastGestureRetryAt < ClipboardGestureRetryGapMs) {
      return;
    }
    this.lastGestureRetryAt = now;
    this.flushPendingWrite();
  }

  // -- internals ------------------------------------------------------------------------------------------------------

  log(message, level = 'INFO') {
    if (!this.logSink) {
      return;
    }
    try {
      this.logSink(message, level);
    } catch {
      // A failing log sink must never break clipboard sync.
    }
  }

  logOnce(key, message, level = 'INFO') {
    if (this.loggedKeys.has(key)) {
      return;
    }
    if (this.loggedKeys.size >= ClipboardLogOnceLimit) {
      this.loggedKeys.clear();
    }
    this.loggedKeys.add(key);
    this.log(message, level);
  }

  sleep(delayMs) {
    return new Promise((resolve) => {
      this.environment.setTimeout(resolve, delayMs);
    });
  }

  async initialize() {
    try {
      this.capabilities = await this.detectCapabilities(this.environment);
    } catch (error) {
      this.capabilities = { autoRead: false, autoReadReason: 'detection-failed' };
    }
    if (!this.isRunning()) {
      return;
    }
    this.autoReadAllowed = Boolean(this.capabilities && this.capabilities.autoRead);
    if (this.autoReadAllowed) {
      this.log('[CLIPBOARD] Clipboard sync is on: clipboard changes on this PC go to the host and host changes are written here.', 'INFO');
      await this.requestSync('start');
    } else {
      this.log(`[CLIPBOARD] The clipboard of this PC is not read automatically (${describeAutoReadReason(this.capabilities && this.capabilities.autoReadReason)}). Host clipboard changes are still written here.`, 'INFO');
    }
  }

  handlePollTick() {
    if (!this.isRunning() || !this.isPageActive()) {
      return;
    }
    if (this.pendingWrite && this.pendingWrite.waitingFor === 'focus') {
      this.flushPendingWrite();
    }
    if (this.autoReadAllowed && this.activeSyncs === 0) {
      this.requestSync('poll');
    }
  }

  async handleActivated(reason) {
    if (!this.isRunning()) {
      return;
    }
    let localChanged = false;
    if (this.autoReadAllowed) {
      const outcome = await this.requestSync(reason);
      localChanged = outcome.status === 'queued';
    }
    if (!this.isRunning()) {
      return;
    }
    if (localChanged) {
      // Both PCs changed while this page was away. The local copy wins, so the two clipboards do not end up different.
      this.pendingWrite = null;
      return;
    }
    await this.flushPendingWrite();
  }

  async flushPendingWrite() {
    const entry = this.pendingWrite;
    if (!entry || !this.isRunning() || !this.isPageActive()) {
      return;
    }
    this.pendingWrite = null;
    await this.writeRemote(entry);
  }

  /**
   * Serialised clipboard comparison. A comparison that has not started yet is shared by everyone who asks, so a burst of
   * triggers (focus + visibility + poll) costs one read, while a request made after a read started always gets a fresh one.
   */
  requestSync(reason) {
    if (this.queuedSync) {
      return this.queuedSync;
    }
    this.activeSyncs += 1;
    const promise = this.syncTail.then(() => {
      if (this.queuedSync === promise) {
        this.queuedSync = null;
      }
      return this.runCompare(reason, null);
    }).finally(() => {
      this.activeSyncs -= 1;
    });
    this.queuedSync = promise;
    this.syncTail = promise.then(noop, noop);
    return promise;
  }

  /** Reads back what was just written so the (possibly re-encoded or newline-normalised) copy is not sent to the host. */
  requestReadBack(entry) {
    this.activeSyncs += 1;
    const promise = this.syncTail.then(() => this.runCompare('read-back', entry)).finally(() => {
      this.activeSyncs -= 1;
    });
    this.syncTail = promise.then(noop, noop);
    return promise;
  }

  async runCompare(reason, echoFor) {
    try {
      return await this.compareAndQueue(reason, echoFor);
    } catch (error) {
      this.logOnce(`compare-${describeErrorName(error)}`, `[CLIPBOARD] Comparing the clipboard failed (${describeErrorName(error)}).`, 'WARN');
      return { status: 'error' };
    }
  }

  async compareAndQueue(reason, echoFor) {
    if (!this.isRunning() || !this.autoReadAllowed) {
      return { status: this.isRunning() ? 'disabled' : 'inactive' };
    }
    if (!this.isPageActive()) {
      return { status: 'unfocused' };
    }
    const read = await this.readLocal();
    if (!this.isRunning()) {
      return { status: 'inactive' };
    }
    if (!read.ok) {
      return { status: 'unreadable' };
    }
    if (read.empty) {
      return { status: 'empty' };
    }
    if (read.tooLarge) {
      this.logOnce(`too-large-${read.kind}-${read.size}`, `[CLIPBOARD] The clipboard holds ${read.kind} of ${read.size} bytes, over the ${getClipboardMaxBytes(read.kind)} byte limit; it is not sent.`, 'WARN');
      return { status: 'too-large' };
    }
    const hash = fnv1a64Hex(read.bytes);
    if (echoFor) {
      const sameContent = read.kind === echoFor.kind &&
        (read.kind === ClipboardKind.Image || sameTextIgnoringLineEndings(read.bytes, echoFor.bytes, this.environment));
      if (sameContent && this.lastWrittenHash === echoFor.hash) {
        this.echoHashes.add(hash);
      }
      return { status: 'echo', hash };
    }

    if (this.upload && hash === this.upload.hash) {
      // The clipboard went back to what is being uploaded right now: a queued replacement is obsolete.
      if (this.queuedUpload) {
        this.queuedUpload.resolve({ status: 'superseded', hash: this.queuedUpload.hash });
        this.queuedUpload = null;
      }
      return { status: 'unchanged', hash };
    }
    if (this.queuedUpload) {
      if (hash === this.queuedUpload.hash) {
        return { status: 'unchanged', hash };
      }
    } else if (!this.upload && (hash === this.lastSentHash || this.echoHashes.has(hash))) {
      return { status: 'unchanged', hash };
    }
    if (hash === this.failedHash && reason === 'poll' && this.environment.now() - this.failedAt < ClipboardFailedRetryBackoffMs) {
      return { status: 'backoff', hash };
    }
    const done = this.enqueueUpload({ kind: read.kind, bytes: read.bytes, hash, reason, aborted: false, resolve: noop });
    return { status: 'queued', hash, done };
  }

  async readLocal() {
    let result = null;
    try {
      result = await this.withTimeout(
        Promise.resolve().then(() => this.readClipboard(this.environment)),
        ClipboardReadTimeoutMs,
        () => ({ ok: false, reason: 'timeout', errorName: 'TimeoutError', notAllowed: false, retryable: false })
      );
    } catch (error) {
      result = failureFromError(error);
    }
    if (!result || typeof result !== 'object') {
      result = { ok: false, reason: 'error', errorName: 'Error', notAllowed: false, retryable: false };
    }
    if (!result.ok) {
      this.handleReadFailure(result);
    }
    return result;
  }

  handleReadFailure(result) {
    if (!this.isRunning()) {
      return;
    }
    if (result.notAllowed) {
      if (!this.isPageActive()) {
        // "Document is not focused" is a NotAllowedError as well; that is not a permission problem.
        return;
      }
      if (this.autoReadAllowed) {
        this.autoReadAllowed = false;
        this.logOnce('read-blocked', `[CLIPBOARD] The browser refused to let this page read the clipboard (${result.errorName}). Automatic sending is off for this session; host clipboard changes are still written here.`, 'WARN');
      }
      return;
    }
    this.logOnce(`read-${result.reason}-${result.errorName}`, `[CLIPBOARD] Reading the clipboard failed (${result.errorName || result.reason}).`, 'WARN');
  }

  withTimeout(promise, timeoutMs, onTimeout) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = this.environment.setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(onTimeout());
        }
      }, timeoutMs);
      promise.then((value) => {
        if (!settled) {
          settled = true;
          this.environment.clearTimeout(timer);
          resolve(value);
        }
      }, (error) => {
        if (!settled) {
          settled = true;
          this.environment.clearTimeout(timer);
          resolve(failureFromError(error));
        }
      });
    });
  }

  // -- uploads ----------------------------------------------------------------------------------------------------------

  enqueueUpload(item) {
    return new Promise((resolve) => {
      item.resolve = resolve;
      if (this.upload) {
        if (this.queuedUpload) {
          this.queuedUpload.resolve({ status: 'superseded' });
        }
        this.queuedUpload = item;
        return;
      }
      this.beginUpload(item);
    });
  }

  beginUpload(item) {
    this.upload = item;
    this.runUpload(item).catch(noop);
  }

  async runUpload(item) {
    let status = 'sent';
    try {
      const plan = planClipboardTransfer(item.kind, item.bytes, { now: () => this.environment.now() });
      if (!plan) {
        status = 'rejected';
      } else {
        this.log(`[CLIPBOARD] Sending ${plan.kind} to the host (${plan.size} bytes, ${plan.total} chunk${plan.total === 1 ? '' : 's'}, id ${plan.id}).`, 'INFO');
        for (let index = 0; index < plan.total; index += 1) {
          if (!this.isRunning() || item.aborted) {
            status = 'aborted';
            break;
          }
          const accepted = await this.sendMessage(buildClipboardMessage(plan, item.bytes, index));
          if (accepted === false) {
            status = 'failed';
            break;
          }
        }
      }
    } catch (error) {
      status = 'failed';
      this.logOnce(`upload-${describeErrorName(error)}`, `[CLIPBOARD] Sending the clipboard to the host failed (${describeErrorName(error)}).`, 'WARN');
    }

    this.upload = null;
    if (status === 'sent' && !item.aborted) {
      // From here on the host holds this content: it becomes the baseline and any earlier "written" baseline is obsolete.
      this.lastSentHash = item.hash;
      this.lastWrittenHash = null;
      this.echoHashes = new Set();
      this.failedHash = null;
    } else if (status === 'failed') {
      this.failedHash = item.hash;
      this.failedAt = this.environment.now();
      this.logOnce('send-failed', '[CLIPBOARD] The clipboard could not be handed to the control channel (no open DataChannel or socket). It is retried on the next check.', 'WARN');
    }
    item.resolve({ status, hash: item.hash });

    const next = this.queuedUpload;
    this.queuedUpload = null;
    if (next && this.isRunning()) {
      this.beginUpload(next);
      return;
    }
    if (next) {
      next.resolve({ status: 'aborted', hash: next.hash });
    }
    this.notifyIdle();
  }

  /** Drops what is queued and stops the running upload at the next chunk boundary (newest content wins). */
  cancelOutbound() {
    if (this.queuedUpload) {
      this.queuedUpload.resolve({ status: 'superseded', hash: this.queuedUpload.hash });
      this.queuedUpload = null;
    }
    if (this.upload) {
      this.upload.aborted = true;
    }
    if (this.upload === null) {
      this.notifyIdle();
    }
  }

  notifyIdle() {
    if (this.upload !== null || this.queuedUpload !== null) {
      return;
    }
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  // -- writes -----------------------------------------------------------------------------------------------------------

  writeRemote(entry) {
    const run = () => this.performWrite(entry);
    const next = this.writeChain.then(run, run);
    this.writeChain = next.then(noop, noop);
    return next;
  }

  async performWrite(entry) {
    if (!this.isRunning()) {
      return 'inactive';
    }
    // Remembered before the write so a poll that runs while the write completes never mistakes the content for a local change.
    const previousWritten = this.lastWrittenHash;
    const previousEchoes = this.echoHashes;
    this.lastWrittenHash = entry.hash;
    this.echoHashes = new Set([entry.hash]);

    let result = null;
    try {
      result = await this.writeClipboard(this.environment, entry.kind, entry.bytes);
    } catch (error) {
      result = failureFromError(error);
    }
    if (!this.isRunning()) {
      return 'inactive';
    }
    if (!result || !result.ok) {
      this.lastWrittenHash = previousWritten;
      this.echoHashes = previousEchoes;
      const errorName = result && result.errorName ? result.errorName : 'Error';
      if (result && result.retryable) {
        if (!this.pendingWrite) {
          this.pendingWrite = { ...entry, waitingFor: 'gesture' };
        }
        this.logOnce(`write-blocked-${entry.kind}`, `[CLIPBOARD] The browser did not allow writing ${entry.kind} to the clipboard yet (${errorName}); it is written at the next click or key press.`, 'WARN');
        return 'blocked';
      }
      this.logOnce(`write-failed-${entry.kind}-${errorName}`, `[CLIPBOARD] Writing ${entry.kind} from the host to the clipboard failed (${errorName}).`, 'WARN');
      return 'failed';
    }

    this.lastSentHash = null;
    this.cancelOutbound();
    this.log(`[CLIPBOARD] Wrote ${entry.kind} from the host to this PC's clipboard (${entry.bytes.length} bytes).`, 'INFO');
    await this.initialization;
    if (this.canAutoRead() && this.isPageActive()) {
      await this.requestReadBack(entry);
    }
    return 'written';
  }
}
