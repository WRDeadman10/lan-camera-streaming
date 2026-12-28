/**
 * @file super-admin.js
 * Super admin ("Lord Voldemort"): password check, sessions and the "/admin" Socket.IO namespace of the admin page.
 */

import crypto from 'node:crypto';
import { AccessPinGuard } from './access-pin-guard.js';

export const SuperAdminName = 'Lord Voldemort';

const SessionLifetimeMs = 12 * 60 * 60 * 1000;
const MaxSessions = 50;
const MaxPasswordLength = 200;
const StatePushIntervalMs = 2000;

export class SuperAdminAuth {
  /**
   * @param {string} password - Empty means that the role is switched off
   * @param {Object} [logger]
   * @param {Function} [now]
   */
  constructor(password, logger = null, now = Date.now) {
    this.now = now;
    this.guard = new AccessPinGuard(logger, now);
    this.digestKey = crypto.randomBytes(32);
    this.passwordDigest = password ? this.digest(password) : null;
    this.sessions = new Map(); // token -> time it expires
  }

  isConfigured() {
    return this.passwordDigest !== null;
  }

  // Digests are compared instead of the texts, so the time a comparison takes tells nothing about the password.
  digest(text) {
    return crypto.createHmac('sha256', this.digestKey).update(text).digest('base64');
  }

  /**
   * @param {string} address - Client address, for the limit on guessing
   * @param {unknown} candidate - Password sent by the client
   * @returns {{ ok: boolean, code: string|null, token: string|null, retryAfterSeconds: number }}
   */
  login(address, candidate) {
    if (!this.isConfigured()) {
      return { ok: false, code: 'NOT_CONFIGURED', token: null, retryAfterSeconds: 0 };
    }
    if (typeof candidate !== 'string' || candidate.trim() === '') {
      return { ok: false, code: 'AUTH_REQUIRED', token: null, retryAfterSeconds: 0 };
    }
    const candidateDigest = this.digest(candidate.trim().slice(0, MaxPasswordLength));
    const { ok, retryAfterSeconds } = this.guard.verify(address, candidateDigest, this.passwordDigest);
    if (!ok) {
      return { ok: false, code: retryAfterSeconds > 0 ? 'LOCKED_OUT' : 'WRONG_PASSWORD', token: null, retryAfterSeconds };
    }
    return { ok: true, code: null, token: this.createSession(), retryAfterSeconds: 0 };
  }

  createSession() {
    const now = this.now();
    for (const [token, expiresAt] of this.sessions) {
      if (expiresAt <= now) {
        this.sessions.delete(token);
      }
    }
    if (this.sessions.size >= MaxSessions) {
      this.sessions.delete(this.sessions.keys().next().value);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    this.sessions.set(token, now + SessionLifetimeMs);
    return token;
  }

  isValid(token) {
    return typeof token === 'string' && (this.sessions.get(token) || 0) > this.now();
  }

  logout(token) {
    this.sessions.delete(token);
  }
}

/**
 * Serves the admin page over its own namespace, so its connection never counts as a visitor of a room.
 * @param {import('socket.io').Server} io
 * @param {Object} options
 * @param {SuperAdminAuth} options.auth
 * @param {Object} options.logger
 * @param {function(Object): string} options.getAddress - Client address of a socket
 * @param {function(): Object} options.buildState - Everything the admin page shows
 * @param {Object<string, function(Object): Object>} options.actions - Event name -> action; returns the answer
 * @param {function(string, Object): void} options.recordActivity
 * @returns {{ stop: function(): void }}
 */
export function setupSuperAdmin(io, { auth, logger, getAddress, buildState, actions, recordActivity }) {
  const namespace = io.of('/admin');
  let pushTimer = null;

  function stop() {
    clearInterval(pushTimer);
    pushTimer = null;
  }

  function endSession(socket) {
    socket.emit('admin:session-expired');
    socket.disconnect();
  }

  function pushState() {
    const state = namespace.sockets.size > 0 ? buildState() : null;
    for (const socket of namespace.sockets.values()) {
      if (auth.isValid(socket.data.adminToken)) {
        socket.emit('admin:state', state);
      } else {
        endSession(socket);
      }
    }
  }

  namespace.use((socket, next) => {
    const credentials = socket.handshake.auth || {};
    if (auth.isValid(credentials.token)) {
      socket.data.adminToken = credentials.token;
      next();
      return;
    }
    const address = getAddress(socket);
    const result = auth.login(address, credentials.password);
    if (!result.ok) {
      if (result.code === 'WRONG_PASSWORD' || result.code === 'LOCKED_OUT') {
        logger.warn(`Super admin login refused for ${address} (${result.code})`);
        recordActivity('admin-refused', { address });
      }
      const refusal = new Error('Super admin login refused');
      refusal.data = { code: result.code, retryAfterSeconds: result.retryAfterSeconds };
      next(refusal);
      return;
    }
    logger.info(`Super admin logged in from ${address}`);
    recordActivity('admin-login', { address });
    socket.data.adminToken = result.token;
    next();
  });

  namespace.on('connection', (socket) => {
    socket.emit('admin:session', { token: socket.data.adminToken });
    socket.emit('admin:state', buildState());
    if (!pushTimer) {
      pushTimer = setInterval(pushState, StatePushIntervalMs);
      pushTimer.unref();
    }

    for (const [eventName, action] of Object.entries(actions)) {
      socket.on(eventName, (payload, callback) => {
        const reply = typeof callback === 'function' ? callback : () => {};
        if (!auth.isValid(socket.data.adminToken)) {
          reply({ success: false, error: 'The session has expired.' });
          endSession(socket);
          return;
        }
        if (!payload || typeof payload !== 'object') {
          reply({ success: false, error: 'Invalid payload.' });
          return;
        }
        try {
          reply(action(payload));
        } catch (err) {
          logger.error(`Error in ${eventName}: ${err.message}`);
          reply({ success: false, error: 'Internal error.' });
        }
        pushState();
      });
    }

    socket.on('admin:logout', () => {
      auth.logout(socket.data.adminToken);
      pushState(); // other tabs of the same session end too
    });

    socket.on('disconnect', () => {
      if (namespace.sockets.size === 0) {
        stop();
      }
    });
  });

  return { stop };
}
