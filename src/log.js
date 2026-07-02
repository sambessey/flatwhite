/**
 * Ring buffer of recent proxy decisions — "what did the network do to my
 * request?" Exported via GET /api/log so a failing test run or bug report can
 * carry the network weather along with it.
 */

export class RequestLog {
  constructor(capacity = 500) {
    this.capacity = capacity;
    this.entries = [];
    this.dropped = 0;
  }

  /**
   * @param {Object} entry - { method, path, action, latencyMs, status?,
   *   durationMs?, kind? ('http'|'ws'), detail? }
   */
  add(entry) {
    this.entries.push({ ts: Date.now(), ...entry });
    if (this.entries.length > this.capacity) {
      this.entries.shift();
      this.dropped++;
    }
  }

  /** Most recent first. */
  recent(limit = 100) {
    return this.entries.slice(-limit).reverse();
  }

  stats() {
    const byAction = {};
    for (const e of this.entries) {
      byAction[e.action] = (byAction[e.action] || 0) + 1;
    }
    return { total: this.entries.length + this.dropped, byAction };
  }

  clear() {
    this.entries = [];
    this.dropped = 0;
  }
}
