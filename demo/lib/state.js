'use strict';
const {
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} = require('node:fs');

/**
 * What the simulated provider holds, and what the person asked the simulation to
 * do. Written to a file, so a restarted container finds its servers again.
 */
class State {
  constructor(file, now = Date.now) {
    this.file = file;
    this.now = now;
    this.unexpected = new Map();
    this.data =
      file && existsSync(file)
        ? JSON.parse(readFileSync(file, 'utf8'))
        : State.empty();
  }

  static empty() {
    return {
      lastId: 1000,
      networks: [],
      servers: [],
      firewalls: [],
      sshKeys: [],
      boots: {},
      load: [],
      failNext: false,
    };
  }

  nextId() {
    this.data.lastId += 1;
    return this.data.lastId;
  }

  save() {
    if (!this.file) return;
    writeFileSync(`${this.file}.new`, JSON.stringify(this.data));
    renameSync(`${this.file}.new`, this.file);
  }

  restore(data) {
    this.data = structuredClone(data);
    this.unexpected.clear();
    this.save();
  }

  /** Whether more visitors than one server can serve were being simulated at a moment. */
  loadedAt(at = this.now()) {
    let on = false;
    for (const change of this.data.load) if (change.at <= at) on = change.on;
    return on;
  }

  setLoad(on) {
    if (this.loadedAt() === on) return;
    this.data.load.push({ at: this.now(), on });
    this.save();
  }

  /** Servers that joined the cluster by a moment; one told to fail never does. */
  joinedAt(at = this.now()) {
    return Object.entries(this.data.boots)
      .filter(([, boot]) => boot.readyAt !== null && boot.readyAt <= at)
      .map(([name]) => name);
  }

  /** A request the simulation does not know: refused, and kept for the test that must find none. */
  note(kind, what) {
    const key = `${kind} ${what}`;
    this.unexpected.set(key, (this.unexpected.get(key) ?? 0) + 1);
  }
}

module.exports = { State };
