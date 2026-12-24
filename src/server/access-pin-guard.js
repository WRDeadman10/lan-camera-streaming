/**
 * @file access-pin-guard.js
 * Limits guessing of the access PIN on the routes that take it with every request (HTTP and RTSP).
 */

import crypto from 'node:crypto';
import net from 'node:net';

const MaxWrongPins = 5;
const WindowMs = 60000;
const LockoutMs = 30000;

/**
 * One client can pick any of the 2^64 addresses of its own IPv6 network, so those count as one address.
 * @param {string} address
 * @returns {string}
 */
function toAddressKey(address) {
  const plain = String(address || 'unknown').split('%')[0].replace(/^::ffff:(?=\d+\.)/i, '');
  if (!net.isIPv6(plain)) {
    return plain;
  }
  const [head, tail] = plain.toLowerCase().split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const tailGroups = tail ? tail.split(':') : [];
    while (groups.length + tailGroups.length < 8) {
      groups.push('0');
    }
  }
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

/**
 * Counts DIFFERENT wrong PINs per address, not failed requests: a virtual camera or player that keeps retrying one
 * outdated PIN learns nothing, and must not lock out everybody behind the same address.
 */
export class AccessPinGuard {
  constructor(logger = null, now = Date.now) {
    this.logger = logger;
    this.now = now;
    this.records = new Map(); // address -> { wrongPins: Map<hash, time>, blockedUntil }
    this.lastSweepAt = now();
  }

  /**
   * @param {string} address - Client address
   * @param {unknown} candidatePin - PIN sent by the client
   * @param {string} accessPin - The right PIN
   * @returns {{ ok: boolean, retryAfterSeconds: number }} retryAfterSeconds > 0 means locked out; the PIN was not looked at.
   */
  verify(address, candidatePin, accessPin) {
    // A request without a PIN is no guess: RTSP players always ask once before they send the credentials.
    if (typeof candidatePin !== 'string' || candidatePin === '') {
      return { ok: false, retryAfterSeconds: 0 };
    }

    const now = this.now();
    const key = toAddressKey(address);
    const record = this.records.get(key);
    if (record && record.blockedUntil > now) {
      return { ok: false, retryAfterSeconds: Math.ceil((record.blockedUntil - now) / 1000) };
    }

    // A right PIN does not clear the record: somebody streaming from the same address would reset the count of a guesser.
    if (candidatePin === accessPin) {
      return { ok: true, retryAfterSeconds: 0 };
    }

    this.recordWrongPin(key, candidatePin, now);
    return { ok: false, retryAfterSeconds: 0 };
  }

  recordWrongPin(key, candidatePin, now) {
    this.sweep(now);
    let record = this.records.get(key);
    if (!record) {
      record = { wrongPins: new Map(), blockedUntil: 0 };
      this.records.set(key, record);
    }
    this.forgetOldPins(record, now);

    // Hashed because a wrong PIN is often a typo of the right one, or a PIN used elsewhere.
    const hash = crypto.createHash('sha256').update(candidatePin).digest('base64');
    if (record.wrongPins.has(hash)) {
      return;
    }
    record.wrongPins.set(hash, now);
    if (record.wrongPins.size >= MaxWrongPins) {
      record.wrongPins.clear();
      record.blockedUntil = now + LockoutMs;
      this.logger?.warn(`${MaxWrongPins} different wrong access PINs from ${key}: refusing this address for ${LockoutMs / 1000} s`);
    }
  }

  forgetOldPins(record, now) {
    for (const [hash, triedAt] of record.wrongPins) {
      if (now - triedAt >= WindowMs) {
        record.wrongPins.delete(hash);
      }
    }
  }

  // Keeps a server with days of uptime from remembering every address that ever sent a wrong PIN.
  sweep(now) {
    if (now - this.lastSweepAt < WindowMs) {
      return;
    }
    this.lastSweepAt = now;
    for (const [key, record] of this.records) {
      this.forgetOldPins(record, now);
      if (record.wrongPins.size === 0 && record.blockedUntil <= now) {
        this.records.delete(key);
      }
    }
  }
}
