/**
 * @file visitor-log.js
 * Remembers in memory who opened a page recently, for the super admin page. Nothing is written to disk.
 */

const MaxVisitors = 200;
const MaxUserAgentLength = 300;
const ForgetAfterMs = 24 * 60 * 60 * 1000;

const PageNames = new Map([
  ['/', 'hub'],
  ['/index.html', 'hub'],
  ['/sender', 'sender'],
  ['/sender.html', 'sender'],
  ['/viewer', 'viewer'],
  ['/viewer.html', 'viewer'],
  ['/call', 'call'],
  ['/call.html', 'call'],
  ['/admin', 'admin'],
  ['/admin.html', 'admin']
]);

export class VisitorLog {
  constructor(now = Date.now) {
    this.now = now;
    this.visitors = new Map(); // address + browser -> visitor, the most recent one last
  }

  /**
   * @param {string} address
   * @param {string} userAgent
   * @param {string} path - Path of the request; only pages are counted
   */
  record(address, userAgent, path) {
    const page = PageNames.get(path);
    if (!page) {
      return;
    }
    const now = this.now();
    const browser = String(userAgent || '').slice(0, MaxUserAgentLength);
    const key = `${address}\n${browser}`;
    const visitor = this.visitors.get(key) || { address, userAgent: browser, firstSeenAt: now, visits: 0 };
    visitor.page = page;
    visitor.lastSeenAt = now;
    visitor.visits += 1;
    this.visitors.delete(key);
    this.visitors.set(key, visitor);
    if (this.visitors.size > MaxVisitors) {
      this.visitors.delete(this.visitors.keys().next().value);
    }
  }

  /** @returns {Array<Object>} The most recent visitor first */
  list() {
    const cutoff = this.now() - ForgetAfterMs;
    for (const [key, visitor] of this.visitors) {
      if (visitor.lastSeenAt < cutoff) {
        this.visitors.delete(key);
      }
    }
    return Array.from(this.visitors.values()).reverse();
  }
}
