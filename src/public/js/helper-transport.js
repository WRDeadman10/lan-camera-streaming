/**
 * @file helper-transport.js
 * Finds and talks to the native remote-control helper from the browser, whatever the server topology is.
 *
 * The helper always runs on the SAME PC as the browser that shows the sender page (it injects input into that PC and
 * captures its screen). The Node server may run anywhere:
 *   - on the same PC (localhost, LAN IP or zrok tunnel): both the browser and the server can reach 127.0.0.1:<port>;
 *   - on a remote VM (https://lan-camera.duckdns.org): only the BROWSER can reach the helper, so the page must talk to
 *     http://127.0.0.1:<port> directly. Routing through the server (/api/helper/*) would hit the VM's own loopback.
 *
 * Detection therefore prefers a direct connection to the browser-local helper and only falls back to the server-side
 * proxy (which is correct only when the server shares the machine, and is the only option for browsers that block
 * http://127.0.0.1 from an https page).
 */

export const HelperDefaultPort = 8765;
export const HelperPortScanCount = 21;
export const HelperStoredPortKey = 'lancam_helper_port';

const HelperProbeTimeoutMs = 900;
const HelperScanCooldownMs = 20000;

export const HelperMode = Object.freeze({
  Unknown: 'unknown',
  Direct: 'direct',
  Proxy: 'proxy',
  None: 'none'
});

/**
 * True when the host name always means "this machine" (the server is then certainly co-located with the helper).
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string' || hostname.length === 0) {
    return false;
  }
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '::1' || host === '[::1]' || host.endsWith('.localhost') || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Ports the helper may listen on: it tries its preferred port and then the next 20 before an ephemeral one.
 * @param {number|null} storedPort - last port that worked in this browser
 * @param {number|null} serverHint - port reported by a co-located server (loopback origins only)
 * @returns {{ first: number[], rest: number[] }}
 */
export function buildHelperPortPlan(storedPort, serverHint) {
  const first = [];
  const pushUnique = (list, value) => {
    if (Number.isInteger(value) && value > 0 && value <= 65535 && !first.includes(value) && !list.includes(value)) {
      list.push(value);
    }
  };
  pushUnique(first, storedPort);
  pushUnique(first, serverHint);
  pushUnique(first, HelperDefaultPort);
  const rest = [];
  for (let offset = 0; offset < HelperPortScanCount; offset += 1) {
    pushUnique(rest, HelperDefaultPort + offset);
  }
  return { first, rest: rest.filter((port) => !first.includes(port)) };
}

/**
 * A reply really comes from the helper (and not from another service that happens to use the port).
 * @param {*} data
 * @returns {boolean}
 */
export function isHelperHealth(data) {
  return Boolean(data) && data.status === 'ok' && (data.running === true || typeof data.heldKeys === 'number');
}

export class HelperTransport {
  /**
   * @param {Object} options
   * @param {string} options.hostname - window.location.hostname
   * @param {Function} options.fetchFn - fetch implementation
   * @param {Object} [options.storage] - localStorage-like (getItem/setItem)
   * @param {Function} [options.getPin] - returns the access PIN for the server-side proxy
   * @param {number} [options.probeTimeoutMs]
   * @param {Function} [options.now]
   */
  constructor(options) {
    this.hostname = options.hostname || '';
    this.fetchFn = options.fetchFn;
    this.storage = options.storage || null;
    this.getPin = typeof options.getPin === 'function' ? options.getPin : () => '';
    this.probeTimeoutMs = typeof options.probeTimeoutMs === 'number' ? options.probeTimeoutMs : HelperProbeTimeoutMs;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();

    this.mode = HelperMode.Unknown;
    this.port = HelperDefaultPort;
    this.lastHealth = null;
    // The helper only serves web pages the user has allowed (it shows a dialog on that PC the first time). Helpers
    // that predate this check do not report the field and are treated as open.
    this.authorized = true;
    this.lastScanAt = 0;
    this.pendingDetect = null;
    // Whether the server may relay input to this PC's helper: it runs on this PC AND has its helper bridge enabled
    // (ENABLE_CONTROL_BRIDGE). Unknown until the page has asked the server, so input never goes to a relay that drops it.
    this.serverColocated = false;
  }

  /**
   * @param {boolean} colocated
   */
  markServerColocated(colocated) {
    this.serverColocated = Boolean(colocated);
  }

  /** @returns {boolean} true when the server may deliver input to this PC's helper on the page's behalf. */
  canRelayThroughServer() {
    return this.mode === HelperMode.Proxy || this.serverColocated;
  }

  /** @returns {boolean} true when the page itself is served from this machine. */
  isLoopbackOrigin() {
    return isLoopbackHostname(this.hostname);
  }

  /** @returns {boolean} */
  isDirect() {
    return this.mode === HelperMode.Direct;
  }

  /** @returns {boolean} */
  isProxy() {
    return this.mode === HelperMode.Proxy;
  }

  /**
   * @param {string} path - helper path such as '/health'
   * @returns {string}
   */
  httpUrl(path) {
    if (this.mode === HelperMode.Proxy) {
      return `/api/helper${path}`;
    }
    return `http://127.0.0.1:${this.port}${path}`;
  }

  /** @returns {string} */
  wsUrl() {
    return `ws://127.0.0.1:${this.port}`;
  }

  /** @returns {string} fetch() "mode" option */
  fetchMode() {
    return this.mode === HelperMode.Proxy ? 'same-origin' : 'cors';
  }

  /**
   * @param {boolean} [includeJson=true]
   * @returns {Object}
   */
  headers(includeJson = true) {
    const headers = {};
    if (includeJson) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.mode === HelperMode.Proxy) {
      headers['X-Access-Pin'] = this.getPin() || '123456';
    }
    return headers;
  }

  /** Forget the detected route (call when the helper stops answering). */
  reset() {
    this.mode = HelperMode.Unknown;
    this.lastHealth = null;
  }

  /**
   * Ask the helper to let this page use it. The helper shows a confirmation dialog on the PC and answers when the user
   * has decided, so this can take a while and has no timeout of its own. After a refusal it does not ask again for a while
   * and says how long (retryAfterSeconds).
   * @returns {Promise<{ authorized: boolean, unreachable: boolean, retryAfterSeconds?: number }>}
   */
  async authorize() {
    if (this.mode !== HelperMode.Direct) {
      return { authorized: this.authorized, unreachable: false };
    }
    try {
      const res = await this.fetchFn(`http://127.0.0.1:${this.port}/authorize`, { method: 'POST', mode: 'cors' });
      const data = await res.json().catch(() => ({}));
      this.authorized = Boolean(data && data.authorized === true);
      const outcome = { authorized: this.authorized, unreachable: false };
      if (data && data.error === 'denied_recently' && data.retryAfterSeconds > 0) {
        outcome.retryAfterSeconds = Math.ceil(data.retryAfterSeconds);
      }
      return outcome;
    } catch {
      return { authorized: false, unreachable: true };
    }
  }

  /**
   * @private
   * @param {Object} health
   */
  _applyHealth(health) {
    this.lastHealth = health;
    this.authorized = !health || health.authorized !== false;
  }

  /**
   * @private
   * @returns {number|null}
   */
  _readStoredPort() {
    if (!this.storage) {
      return null;
    }
    try {
      const parsed = parseInt(this.storage.getItem(HelperStoredPortKey), 10);
      return Number.isInteger(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * @private
   * @param {number} port
   */
  _rememberPort(port) {
    if (!this.storage) {
      return;
    }
    try {
      this.storage.setItem(HelperStoredPortKey, String(port));
    } catch {
      // storage can be blocked (private mode); detection simply runs again next time
    }
  }

  /**
   * @private
   * @param {string} url
   * @param {Object} [init]
   * @returns {Promise<Object|null>} parsed JSON body, or null on any failure
   */
  async _getJson(url, init = {}) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.probeTimeoutMs) : null;
    try {
      const res = await this.fetchFn(url, { ...init, method: 'GET', signal: controller ? controller.signal : undefined });
      if (!res || !res.ok) {
        return null;
      }
      return await res.json();
    } catch {
      return null;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * @private
   * @param {number[]} ports
   * @returns {Promise<{ port: number, health: Object }|null>} first helper that answers
   */
  async _probePorts(ports) {
    if (ports.length === 0) {
      return null;
    }
    const results = await Promise.all(ports.map(async (port) => {
      const data = await this._getJson(`http://127.0.0.1:${port}/health`, { mode: 'cors' });
      return isHelperHealth(data) ? { port, health: data } : null;
    }));
    // Lowest port wins so the result is deterministic when several helpers (e.g. service worker + user helper) answer.
    return results.find((entry) => entry !== null) || null;
  }

  /**
   * @private
   * @returns {Promise<number|null>} port reported by a co-located server (only meaningful on loopback origins)
   */
  async _readServerPortHint() {
    if (!this.isLoopbackOrigin()) {
      return null;
    }
    const info = await this._getJson('/api/helper-info', { mode: 'same-origin' });
    return info && Number.isInteger(info.port) ? info.port : null;
  }

  /**
   * Work out how to reach the helper. Safe to call often: concurrent calls share one run and a failed full scan is
   * not repeated for a few seconds unless force is set.
   * @param {Object} [options]
   * @param {boolean} [options.force=false]
   * @returns {Promise<{ mode: string, port: number, health: Object|null }>}
   */
  detect(options = {}) {
    if (this.pendingDetect) {
      return this.pendingDetect;
    }
    this.pendingDetect = this._detect(Boolean(options.force)).finally(() => {
      this.pendingDetect = null;
    });
    return this.pendingDetect;
  }

  /**
   * @private
   * @param {boolean} force
   * @returns {Promise<{ mode: string, port: number, health: Object|null }>}
   */
  async _detect(force) {
    // Fast path: the route that worked last time still works.
    if (this.mode === HelperMode.Direct) {
      const health = await this._getJson(`http://127.0.0.1:${this.port}/health`, { mode: 'cors' });
      if (isHelperHealth(health)) {
        this._applyHealth(health);
        return this._result();
      }
      this.reset();
    } else if (this.mode === HelperMode.Proxy) {
      const health = await this._getJson('/api/helper/health', { mode: 'same-origin' });
      if (isHelperHealth(health)) {
        this._applyHealth(health);
        return this._result();
      }
      this.reset();
    }

    const plan = buildHelperPortPlan(this._readStoredPort(), await this._readServerPortHint());
    let found = await this._probePorts(plan.first);

    const scanAllowed = force || this.now() - this.lastScanAt >= HelperScanCooldownMs;
    if (!found && scanAllowed) {
      this.lastScanAt = this.now();
      found = await this._probePorts(plan.rest);
    }

    if (found) {
      this.mode = HelperMode.Direct;
      this.port = found.port;
      this._applyHealth(found.health);
      this._rememberPort(found.port);
      return this._result();
    }

    // A server on the same machine can reach the helper even when this browser may not (mixed-content or local
    // network access blocked). On a remote server this answers 503 and we report that no helper is available.
    const proxied = await this._getJson('/api/helper/health', { mode: 'same-origin' });
    if (isHelperHealth(proxied)) {
      this.mode = HelperMode.Proxy;
      this._applyHealth(proxied);
      this.authorized = true; // the server's own loopback call carries no web origin
      return this._result();
    }

    this.mode = HelperMode.None;
    this.lastHealth = null;
    return this._result();
  }

  /**
   * @private
   * @returns {{ mode: string, port: number, health: Object|null }}
   */
  _result() {
    return { mode: this.mode, port: this.port, health: this.lastHealth, authorized: this.authorized };
  }
}
