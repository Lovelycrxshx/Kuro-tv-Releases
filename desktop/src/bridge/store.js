'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * One small JSON document in the user data folder.
 *
 * The Android build keeps this state in SharedPreferences; on the desktop it is a
 * single atomically-replaced file, so a crash mid-write can never truncate the
 * library. Writes are debounced (players save progress every few seconds).
 */
class Store {
  constructor(file) {
    this.file = file;
    this.data = {};
    this.timer = null;
    this.pendingWrite = false;
    this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) this.data = parsed;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        // Keep a copy of anything unreadable instead of silently overwriting it.
        try {
          fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
        } catch (_) {}
      }
      this.data = {};
    }
  }

  get(key, fallback) {
    return Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key] : fallback;
  }

  has(key) {
    return Object.prototype.hasOwnProperty.call(this.data, key);
  }

  set(key, value) {
    this.data[key] = value;
    this.schedule();
    return value;
  }

  delete(key) {
    delete this.data[key];
    this.schedule();
  }

  /** Merges a flat patch object. */
  merge(patch) {
    if (!patch || typeof patch !== 'object') return;
    for (const [key, value] of Object.entries(patch)) this.data[key] = value;
    this.schedule();
  }

  schedule() {
    this.pendingWrite = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 250);
    if (this.timer.unref) this.timer.unref();
  }

  flush() {
    if (!this.pendingWrite) return;
    this.pendingWrite = false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(this.data, null, 2));
      fs.renameSync(temp, this.file);
    } catch (error) {
      console.error('[kuro] could not save state:', error.message);
    }
  }
}

module.exports = { Store };
