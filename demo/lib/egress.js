'use strict';
// Loaded before Flui with `node --require`: the demo speaks to this container
// and to nobody else, whatever a page or a job would like to fetch.
const { appendFileSync } = require('node:fs');
const net = require('node:net');
const dns = require('node:dns');

const LOCAL = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
  '0.0.0.0',
  '',
]);
const seen = new Set();

function refuse(host) {
  if (!seen.has(host)) {
    seen.add(host);
    if (process.env.FLUI_DEMO_EGRESS_LOG)
      appendFileSync(process.env.FLUI_DEMO_EGRESS_LOG, `${host}\n`);
  }
  return Object.assign(
    new Error(`The Flui demo makes no outside connections: ${host}`),
    { code: 'ENETUNREACH' },
  );
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host =
    typeof first === 'object' && first !== null
      ? first.path
        ? ''
        : (first.host ?? '')
      : typeof args[1] === 'string'
        ? args[1]
        : '';
  if (LOCAL.has(host)) return connect.apply(this, args);
  process.nextTick(() => this.destroy(refuse(host)));
  return this;
};

const lookup = dns.lookup;
dns.lookup = function guardedLookup(host, options, callback) {
  const done = typeof options === 'function' ? options : callback;
  if (LOCAL.has(host)) return lookup.apply(dns, arguments);
  process.nextTick(() => done(refuse(host)));
  return {};
};
