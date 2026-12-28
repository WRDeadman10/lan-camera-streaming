/**
 * @file expulsion-list.js
 * Keeps out programs that join again by themselves after the super admin removed them. Control helpers up to 1.0.47 and
 * pages from before an update ignore the notice and are back within seconds. It is not a ban: a person who joins again
 * is let in, and so is a program that somebody starts later.
 */

const AutomaticReturnMs = 15 * 1000; // whoever is back sooner did not wait for a person
const ForgetAfterMs = 60 * 1000; // without a further attempt; the slowest program asks every 15 seconds
const MaxEntries = 200;

export class ExpulsionList {
  constructor(now = Date.now) {
    this.now = now;
    this.entries = new Map(); // identity -> entry
    this.lastId = 0;
  }

  identify({ roomId, role, name, address, userAgent }) {
    return JSON.stringify([roomId, role, name, address, userAgent]);
  }

  /** @param {{ roomId: string, role: string, name: string, address: string, userAgent: string }} member */
  add(member) {
    this.forgetOld();
    const { roomId, role, name, address, userAgent } = member;
    this.lastId += 1;
    this.entries.set(this.identify(member), { id: this.lastId, roomId, role, name, address, userAgent, expelledAt: this.now(), lastAttemptAt: null, attempts: 0 });
    if (this.entries.size > MaxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
  }

  /**
   * @param {Object} member - Same fields as for add()
   * @param {boolean} isManual - A person asked for it
   * @returns {{ isRefused: boolean, isFirstAttempt: boolean }}
   */
  checkJoin(member, isManual) {
    this.forgetOld();
    const key = this.identify(member);
    const entry = this.entries.get(key);
    if (!entry) {
      return { isRefused: false, isFirstAttempt: false };
    }
    const now = this.now();
    if (isManual || (entry.attempts === 0 && now - entry.expelledAt > AutomaticReturnMs)) {
      this.entries.delete(key);
      return { isRefused: false, isFirstAttempt: false };
    }
    entry.attempts += 1;
    entry.lastAttemptAt = now;
    return { isRefused: true, isFirstAttempt: entry.attempts === 1 };
  }

  forgetOld() {
    const cutoff = this.now() - ForgetAfterMs;
    for (const [key, entry] of this.entries) {
      if ((entry.lastAttemptAt || entry.expelledAt) < cutoff) {
        this.entries.delete(key);
      }
    }
  }

  /** @returns {Array<Object>} Those that keep trying */
  listRefused() {
    this.forgetOld();
    return Array.from(this.entries.values()).filter((entry) => entry.attempts > 0);
  }

  /** @returns {Object|null} The entry that was removed */
  release(id) {
    for (const [key, entry] of this.entries) {
      if (entry.id === id) {
        this.entries.delete(key);
        return entry;
      }
    }
    return null;
  }
}
