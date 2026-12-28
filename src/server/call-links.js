/**
 * @file call-links.js
 * Keys for video call links. A key opens one call only, so a link can be given away without telling the access PIN.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SecretBytes = 32;
const KeyBytes = 16;

/** Next to the other per-user secrets of this app; CALL_LINK_SECRET_FILE overrides it. */
export function resolveCallLinkSecretPath(env = process.env, platform = process.platform) {
  if (env.CALL_LINK_SECRET_FILE) {
    return env.CALL_LINK_SECRET_FILE;
  }
  if (platform === 'win32' && env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, 'LanCamera', 'call-link-secret');
  }
  return path.join(process.cwd(), '.call-link-secret');
}

export class CallLinks {
  /**
   * @param {Object} [options]
   * @param {string} [options.secretPath] - Empty keeps the secret in memory: links end when the server stops
   * @param {Object} [options.logger]
   */
  constructor({ secretPath = '', logger = null } = {}) {
    this.secretPath = secretPath;
    this.logger = logger;
    this.secret = null;
  }

  // Read on first use, so a server on which nobody makes calls never writes the file.
  getSecret() {
    if (!this.secret) {
      this.secret = this.readSecret() || this.createSecret();
    }
    return this.secret;
  }

  readSecret() {
    if (!this.secretPath) {
      return null;
    }
    try {
      const secret = Buffer.from(fs.readFileSync(this.secretPath, 'utf8').trim(), 'base64url');
      return secret.length === SecretBytes ? secret : null;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.logger?.warn(`Cannot read the secret of the call links: ${err.message}`);
      }
      return null;
    }
  }

  createSecret() {
    const secret = crypto.randomBytes(SecretBytes);
    if (this.secretPath) {
      try {
        fs.mkdirSync(path.dirname(this.secretPath), { recursive: true });
        fs.writeFileSync(this.secretPath, secret.toString('base64url'), { encoding: 'utf8', mode: 0o600 });
      } catch (err) {
        this.logger?.warn(`Cannot store the secret of the call links, so they end when the server stops: ${err.message}`);
      }
    }
    return secret;
  }

  /**
   * @param {string} callId
   * @returns {string}
   */
  createKey(callId) {
    return crypto.createHmac('sha256', this.getSecret()).update(`call:${callId}`).digest().subarray(0, KeyBytes).toString('base64url');
  }

  /**
   * @param {string} callId
   * @param {unknown} candidate
   * @returns {boolean}
   */
  isValidKey(callId, candidate) {
    if (typeof candidate !== 'string') {
      return false;
    }
    const expected = Buffer.from(this.createKey(callId));
    const offered = Buffer.from(candidate);
    return offered.length === expected.length && crypto.timingSafeEqual(offered, expected);
  }
}
