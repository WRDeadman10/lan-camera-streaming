/**
 * @file clipboard-relay.js
 * Wire-message validation and flood protection for the clipboard sync relay used during remote control
 * (docs/architecture.md section 26, ADR-054).
 *
 * The server never reassembles, stores or logs clipboard content. It only checks that one wire message (26.1) is well
 * formed, rebuilds it from the known fields, and limits how much a single socket may send.
 */

export const ClipboardMessageType = 'clipboard';
export const ClipboardSubscribeType = 'clipboard_subscribe';

export const ClipboardChunkBytes = 32768;
export const ClipboardMaxTextBytes = 1048576;
export const ClipboardMaxImageBytes = 8388608;
export const ClipboardMaxTotalChunks = 256;
export const ClipboardTransferIdleMs = 15000;
// Base64 text of one full 32 KiB chunk: 4 * ceil(32768 / 3).
export const ClipboardMaxDataChars = 43692;
export const ClipboardTransferIdPattern = /^[A-Za-z0-9_-]{1,32}$/;

export const ClipboardKinds = Object.freeze({
  text: Object.freeze({ mime: 'text/plain', maxBytes: ClipboardMaxTextBytes }),
  image: Object.freeze({ mime: 'image/png', maxBytes: ClipboardMaxImageBytes })
});

// Standard alphabet with '=' padding; the '=' run may only sit at the very end (a JavaScript "$" matches only at the end
// of the input, never before a trailing newline).
const Base64Pattern = /^[A-Za-z0-9+/]*={0,2}$/;

const DefaultMaxBytes = 48 * 1024 * 1024;
const DefaultBytesWindowMs = 60 * 1000;
const DefaultMaxMessages = 400;
const DefaultMessagesWindowMs = 10 * 1000;
const AllowedDecision = Object.freeze({ allowed: true, reason: '', firstRejection: false });

function getKindSpec(kind) {
  return typeof kind === 'string' && Object.hasOwn(ClipboardKinds, kind) ? ClipboardKinds[kind] : null;
}

function isIntegerInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Number of bytes a padded standard-alphabet base64 string decodes to, without allocating the decoded bytes.
 * @param {string} data
 * @returns {number} -1 when the string is not valid padded base64
 */
function decodedByteLength(data) {
  if (data.length % 4 !== 0 || !Base64Pattern.test(data)) {
    return -1;
  }
  let padding = 0;
  if (data.endsWith('==')) {
    padding = 2;
  } else if (data.endsWith('=')) {
    padding = 1;
  }
  return (data.length / 4) * 3 - padding;
}

/**
 * Checks one clipboard wire message (docs/architecture.md 26.1) and returns a sanitized copy that holds only the known
 * fields, or null when anything is off. A violating message is simply not relayed.
 *
 * @param {*} msg value received from a socket (untrusted)
 * @param {(reason: string) => void} [onReject] receives a short, payload-free reason when the message is rejected
 * @returns {{type: string, id: string, kind: string, mime: string, index: number, total: number, size: number, data: string} | null}
 */
export function validateClipboardMessage(msg, onReject) {
  const reject = (reason) => {
    if (typeof onReject === 'function') {
      onReject(reason);
    }
    return null;
  };

  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return reject('message is not an object');
  }
  if (msg.type !== ClipboardMessageType) {
    return reject('message type is not "clipboard"');
  }
  if (typeof msg.id !== 'string' || !ClipboardTransferIdPattern.test(msg.id)) {
    return reject('transfer id is not 1-32 characters of [A-Za-z0-9_-]');
  }

  const kindSpec = getKindSpec(msg.kind);
  if (!kindSpec) {
    return reject('kind is not "text" or "image"');
  }
  if (msg.mime !== kindSpec.mime) {
    return reject('mime does not match the kind');
  }
  if (!isIntegerInRange(msg.total, 1, ClipboardMaxTotalChunks)) {
    return reject('total is not an integer in 1..256');
  }
  if (!isIntegerInRange(msg.size, 1, kindSpec.maxBytes)) {
    return reject('size is not an integer within the limit of the kind');
  }
  if (!isIntegerInRange(msg.index, 0, msg.total - 1)) {
    return reject('index is not an integer in 0..total-1');
  }
  // total must be exactly ceil(size / chunk size): every chunk is full except the last, which holds 1..32768 bytes.
  if (msg.total * ClipboardChunkBytes < msg.size || (msg.total - 1) * ClipboardChunkBytes >= msg.size) {
    return reject('size does not match the chunk count');
  }
  if (typeof msg.data !== 'string' || msg.data.length > ClipboardMaxDataChars) {
    return reject('data is not a string of at most 43692 characters');
  }

  const isLastChunk = msg.index === msg.total - 1;
  const expectedBytes = isLastChunk ? msg.size - (msg.total - 1) * ClipboardChunkBytes : ClipboardChunkBytes;
  const actualBytes = decodedByteLength(msg.data);
  if (actualBytes < 0) {
    return reject('data is not valid padded base64');
  }
  if (actualBytes !== expectedBytes) {
    return reject(`chunk decodes to ${actualBytes} bytes, expected ${expectedBytes}`);
  }

  return {
    type: ClipboardMessageType,
    id: msg.id,
    kind: msg.kind,
    mime: msg.mime,
    index: msg.index,
    total: msg.total,
    size: msg.size,
    data: msg.data
  };
}

function monotonicNowMs() {
  return performance.now();
}

/**
 * Per-socket flood protection for clipboard messages: a sliding window of base64 data bytes (default 48 MiB per 60 s)
 * and a sliding window of message count (default 400 per 10 s). Only accepted messages are recorded, so a flooding
 * socket recovers as soon as its old messages leave the window. A message counts while now - time < window.
 */
export class ClipboardRateLimiter {
  /**
   * @param {object} [options]
   * @param {() => number} [options.now] clock in milliseconds (injectable for tests; defaults to a monotonic clock)
   * @param {number} [options.maxBytes] base64 data bytes allowed per bytes window
   * @param {number} [options.bytesWindowMs]
   * @param {number} [options.maxMessages] messages allowed per messages window
   * @param {number} [options.messagesWindowMs]
   */
  constructor(options = {}) {
    this.now = options.now || monotonicNowMs;
    this.maxBytes = options.maxBytes ?? DefaultMaxBytes;
    this.bytesWindowMs = options.bytesWindowMs ?? DefaultBytesWindowMs;
    this.maxMessages = options.maxMessages ?? DefaultMaxMessages;
    this.messagesWindowMs = options.messagesWindowMs ?? DefaultMessagesWindowMs;
    // socketId -> { times: number[], sizes: number[], limited: boolean }; the arrays hold the accepted messages, oldest first
    this.entries = new Map();
  }

  /**
   * Accepts or refuses one message and records it when accepted.
   * @param {string} socketId
   * @param {number} dataBytes length of the message's base64 data string
   * @returns {{allowed: boolean, reason: string, firstRejection: boolean}} reason is "messages" or "bytes" when refused;
   * firstRejection is true for the first refusal after the socket was last accepted (log once per burst, not per message)
   */
  consume(socketId, dataBytes) {
    const now = this.now();
    const size = Number.isFinite(dataBytes) && dataBytes > 0 ? dataBytes : 0;

    let entry = this.entries.get(socketId);
    if (!entry) {
      entry = { times: [], sizes: [], limited: false };
      this.entries.set(socketId, entry);
    }

    // Drop what has left the longest window, then total what is still inside each window.
    const horizon = now - Math.max(this.bytesWindowMs, this.messagesWindowMs);
    let expired = 0;
    while (expired < entry.times.length && entry.times[expired] <= horizon) {
      expired += 1;
    }
    if (expired > 0) {
      entry.times.splice(0, expired);
      entry.sizes.splice(0, expired);
    }

    let recentMessages = 0;
    let recentBytes = 0;
    for (let i = 0; i < entry.times.length; i += 1) {
      const age = now - entry.times[i];
      if (age < this.messagesWindowMs) {
        recentMessages += 1;
      }
      if (age < this.bytesWindowMs) {
        recentBytes += entry.sizes[i];
      }
    }

    let reason = '';
    if (recentMessages >= this.maxMessages) {
      reason = 'messages';
    } else if (recentBytes + size > this.maxBytes) {
      reason = 'bytes';
    }
    if (reason) {
      const firstRejection = !entry.limited;
      entry.limited = true;
      return { allowed: false, reason, firstRejection };
    }

    entry.limited = false;
    entry.times.push(now);
    entry.sizes.push(size);
    return AllowedDecision;
  }

  /**
   * Drops everything remembered about a socket (call when it disconnects).
   * @param {string} socketId
   */
  forget(socketId) {
    this.entries.delete(socketId);
  }
}
