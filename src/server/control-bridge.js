/**
 * @file control-bridge.js
 * TCP bridge connecting the Node.js application server to the native Windows remote-control helper on 127.0.0.1:8765.
 * Strictly adheres to AGENTS.md conventions (explicit types, no var, safe release).
 */

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_HELPER_PORT = 8765;
const MAX_QUEUED_EVENTS = 64;

/**
 * @param {number} pid
 * @returns {boolean}
 */
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0); // signal 0 only asks whether the process exists
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // it exists, but runs as another user (the helper service)
  }
}

/**
 * Port of the helper on this machine, from %ProgramData%\LanCamera\helper-port.json or %LOCALAPPDATA%\LanCamera\helper-port.json.
 * A helper that crashed leaves its file behind; by now that port can belong to any other program, so the file is ignored.
 * @param {number} configuredPort An explicitly configured port always wins; discovery only replaces the default one.
 * @returns {number}
 */
export function resolveHelperPort(configuredPort) {
  if (configuredPort !== DEFAULT_HELPER_PORT) {
    return configuredPort;
  }
  const candidates = [
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'LanCamera', 'helper-port.json'),
    path.join(process.env.LOCALAPPDATA || '', 'LanCamera', 'helper-port.json')
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const { port, pid } = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const isStale = Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid);
        if (Number.isInteger(port) && port > 0 && port <= 65535 && !isStale) {
          return port;
        }
      }
    } catch {
      // Unreadable or half-written file: use the next one, or the default port.
    }
  }
  return configuredPort;
}

export class ControlBridge {
  /**
   * @param {Object} [options]
   * @param {string} [options.host='127.0.0.1']
   * @param {number} [options.port=8765]
   * @param {string} [options.authToken='']
   * @param {Object} [options.logger]
   */
  constructor(options = {}) {
    this.host = options.host || '127.0.0.1';
    this.configuredPort = typeof options.port === 'number' ? options.port : DEFAULT_HELPER_PORT;
    this.port = this.configuredPort;
    this.authToken = options.authToken || '';
    this.logger = options.logger || console;

    this.socket = null;
    this.connected = false;
    this.authenticated = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.isExplicitlyClosed = false;

    // One connection attempt is shared by all callers; events that arrive meanwhile wait here, in order.
    this.pendingConnect = null;
    this.settleConnect = null;
    this.queuedEvents = [];
    this.isReleaseOwed = false; // events were lost, so the next connection starts by lifting everything

    // Incoming buffer for line-delimited JSON
    this.incomingBuffer = '';

    // Pending response callbacks: Map<string, Function>
    this.pendingCallbacks = new Map();
  }

  /**
   * Connect to native helper. Callers that ask while an attempt is running share that attempt.
   * @returns {Promise<boolean>}
   */
  connect() {
    this.isExplicitlyClosed = false;
    if (this.socket && this.connected) {
      return Promise.resolve(true);
    }
    if (this.pendingConnect) {
      return this.pendingConnect;
    }

    this._cleanupSocket();
    this.port = resolveHelperPort(this.configuredPort);
    this.pendingConnect = new Promise((resolve) => {
      this.settleConnect = resolve;

      const socket = new net.Socket();
      this.socket = socket;
      socket.setNoDelay(true);

      const onConnectSuccess = () => {
        this.connected = true;
        this.reconnectAttempts = 0;
        this.logger.info(`[CONTROL-BRIDGE] Connected to native helper at ${this.host}:${this.port}`);

        if (this.authToken) {
          this._sendAuth(this.authToken);
        } else {
          this.authenticated = true;
        }
        this._finishConnect(true);
      };

      socket.once('connect', onConnectSuccess);

      socket.on('data', (chunk) => {
        this._handleData(chunk);
      });

      socket.on('error', (err) => {
        this.connected = false;
        this.authenticated = false;
        this.logger.debug(`[CONTROL-BRIDGE] Helper socket error: ${err.message}`);
        this._finishConnect(false);
      });

      socket.on('close', () => {
        this.connected = false;
        this.authenticated = false;
        this.logger.debug('[CONTROL-BRIDGE] Helper socket closed');
        this._finishConnect(false);
        if (!this.isExplicitlyClosed) {
          this._scheduleReconnect();
        }
      });

      socket.connect(this.port, this.host);
    });
    return this.pendingConnect;
  }

  /**
   * Answer everybody who waits for the running attempt and deliver, or drop, the events that waited with them.
   * @private
   * @param {boolean} isConnected
   */
  _finishConnect(isConnected) {
    const settle = this.settleConnect;
    if (!settle) {
      return;
    }
    this.settleConnect = null;
    this.pendingConnect = null;
    const events = this.queuedEvents;
    this.queuedEvents = [];
    if (isConnected) {
      if (this.isReleaseOwed) {
        this.isReleaseOwed = false;
        this.releaseAll();
      }
      for (const event of events) {
        this.sendInput(event);
      }
    } else if (events.length > 0) {
      this.isReleaseOwed = true;
    }
    settle(isConnected);
  }

  /**
   * Deliver an input event now, or as soon as the connection that this call opens is there.
   * @param {Object} event
   */
  deliverInput(event) {
    if (this.connected) {
      this.sendInput(event);
      return;
    }
    const last = this.queuedEvents[this.queuedEvents.length - 1];
    if (last && event && last.type === 'mouse_move' && event.type === 'mouse_move') {
      this.queuedEvents[this.queuedEvents.length - 1] = event;
    } else {
      if (this.queuedEvents.length >= MAX_QUEUED_EVENTS) {
        // Leaving out single events could drop the "up" of a key; lift everything instead.
        this.queuedEvents = [];
        this.isReleaseOwed = true;
      }
      this.queuedEvents.push(event);
    }
    this.connect().catch(() => {});
  }

  /**
   * Disconnect from native helper.
   */
  disconnect() {
    this.isExplicitlyClosed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.socket) {
      try {
        // Attempt clean release-all before closing socket
        if (this.connected) {
          this.releaseAll();
        }
      } catch {
        // Ignore during teardown
      }
      this._cleanupSocket();
    }
  }

  /**
   * Clean up socket references and listeners.
   * @private
   */
  _cleanupSocket() {
    if (this.socket) {
      this.socket.removeAllListeners();
      try {
        this.socket.destroy();
      } catch {
        // Ignore destroy error
      }
      this.socket = null;
    }
    this.connected = false;
    this.authenticated = false;
    this.incomingBuffer = '';
    this._finishConnect(false);
  }

  /**
   * Schedule automatic reconnect to helper.
   * @private
   */
  _scheduleReconnect() {
    if (this.reconnectTimer || this.isExplicitlyClosed) {
      return;
    }

    // Back off 2s, 4s, 8s ... up to 30s while the helper is absent, instead of retrying forever at a fixed pace.
    const delayMs = Math.min(30000, 2000 * (2 ** Math.min(this.reconnectAttempts, 4)));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.isExplicitlyClosed && !this.connected) {
        this.connect().catch(() => {});
      }
    }, delayMs);
    if (typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref();
    }
  }

  /**
   * Send auth handshake message.
   * @private
   * @param {string} token
   */
  _sendAuth(token) {
    this._sendRaw({
      type: 'auth',
      token
    });
  }

  /**
   * Handle incoming raw data stream and parse line-delimited JSON.
   * @private
   * @param {Buffer} chunk
   */
  _handleData(chunk) {
    this.incomingBuffer += chunk.toString('utf8');

    let newlineIndex = 0;
    while ((newlineIndex = this.incomingBuffer.indexOf('\n')) !== -1) {
      const line = this.incomingBuffer.slice(0, newlineIndex).trim();
      this.incomingBuffer = this.incomingBuffer.slice(newlineIndex + 1);

      if (line.length > 0) {
        try {
          const parsed = JSON.parse(line);
          this._handleMessage(parsed);
        } catch (err) {
          this.logger.warn(`[CONTROL-BRIDGE] Received malformed JSON from helper: ${line}`);
        }
      }
    }
  }

  /**
   * Process parsed message from native helper.
   * @private
   * @param {Object} msg
   */
  _handleMessage(msg) {
    if (msg.authenticated) {
      this.authenticated = true;
      this.logger.info('[CONTROL-BRIDGE] Helper authentication confirmed');
    }
  }

  /**
   * Send raw message object as line-delimited JSON.
   * @private
   * @param {Object} obj
   * @returns {boolean}
   */
  _sendRaw(obj) {
    if (!this.socket || !this.connected) {
      return false;
    }

    try {
      const payload = `${JSON.stringify(obj)}\n`;
      // write() returns false on backpressure but the data is still queued, so that is not a delivery failure.
      this.socket.write(payload);
      return true;
    } catch (err) {
      this.logger.warn(`[CONTROL-BRIDGE] Failed to write to helper socket: ${err.message}`);
      return false;
    }
  }

  /**
   * Dispatch input event received from controller.
   * Validates structure before sending.
   * @param {Object} event
   * @returns {boolean}
   */
  sendInput(event) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      return false;
    }

    switch (event.type) {
      case 'mouse_move': {
        const x = typeof event.x === 'number' ? Math.max(0, Math.min(1, event.x)) : 0;
        const y = typeof event.y === 'number' ? Math.max(0, Math.min(1, event.y)) : 0;
        return this._sendRaw({ type: 'mouse_move', x, y });
      }

      case 'mouse_move_relative': {
        const dx = typeof event.dx === 'number' ? Math.round(event.dx) : 0;
        const dy = typeof event.dy === 'number' ? Math.round(event.dy) : 0;
        return this._sendRaw({ type: 'mouse_move_relative', dx, dy });
      }

      case 'text': {
        const text = typeof event.text === 'string' ? event.text : '';
        if (!text) {
          return false;
        }
        return this._sendRaw({ type: 'text', text });
      }

      case 'mouse_down':
      case 'mouse_up':
      case 'mouse_click': {
        const button = typeof event.button === 'string' ? event.button : 'left';
        return this._sendRaw({ type: event.type, button });
      }

      case 'mouse_wheel': {
        const deltaY = typeof event.deltaY === 'number' ? Math.round(event.deltaY) : 0;
        const deltaX = typeof event.deltaX === 'number' ? Math.round(event.deltaX) : 0;
        return this._sendRaw({ type: 'mouse_wheel', deltaY, deltaX });
      }

      case 'key_down':
      case 'key_up':
      case 'key_tap': {
        const code = typeof event.code === 'string' ? event.code : '';
        if (!code) {
          return false;
        }
        return this._sendRaw({ type: event.type, code });
      }

      case 'set_display_bounds': {
        const left = typeof event.left === 'number' ? event.left : 0;
        const top = typeof event.top === 'number' ? event.top : 0;
        const width = typeof event.width === 'number' ? event.width : 0;
        const height = typeof event.height === 'number' ? event.height : 0;
        return this._sendRaw({ type: 'set_display_bounds', left, top, width, height });
      }

      case 'release_all': {
        return this.releaseAll();
      }

      case 'emergency_stop': {
        return this.emergencyStop();
      }

      case 'reset_emergency_stop': {
        return this.resetEmergencyStop();
      }

      default:
        return false;
    }
  }

  /**
   * Release all held keys and mouse buttons.
   * @returns {boolean}
   */
  releaseAll() {
    return this._sendRaw({ type: 'release_all' });
  }

  /**
   * Trigger hardware emergency stop.
   * @returns {boolean}
   */
  emergencyStop() {
    return this._sendRaw({ type: 'emergency_stop' });
  }

  /**
   * Reset hardware emergency stop.
   * @returns {boolean}
   */
  resetEmergencyStop() {
    return this._sendRaw({ type: 'reset_emergency_stop' });
  }

  /**
   * Send ping to helper.
   * @returns {boolean}
   */
  ping() {
    return this._sendRaw({ type: 'ping' });
  }

  /**
   * Check if bridge is connected to helper.
   * @returns {boolean}
   */
  isConnected() {
    return this.connected && (this.authToken ? this.authenticated : true);
  }
}
