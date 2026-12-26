'use strict';
const { send, readBody } = require('./http');
const { CLUSTER } = require('./world');

/** Questions about traffic and sign-ins that this cluster has no measurement for. */
const NOTHING_MEASURED = [
  /traefik_(router|service)_request/,
  /^flui:ssh_logins/,
];

const vector = (value, now) => ({
  status: 'success',
  data: {
    resultType: 'vector',
    result:
      value === null
        ? []
        : [{ metric: {}, value: [now / 1000, String(value)] }],
  },
});

/**
 * The measurements Flui queries itself, from the same figures its pages show.
 * @param busy how busy the cluster is, all its servers together
 */
function measurementsHandler(state, busy) {
  return async function answer(req, res) {
    const url = new URL(req.url, 'http://simulation');
    const body =
      req.method === 'POST' ? (await readBody(req)).toString('utf8') : '';
    const query =
      url.searchParams.get('query') ??
      new URLSearchParams(body).get('query') ??
      '';
    const now = state.now();
    if (url.pathname === '/api/v1/query') {
      const whole =
        query.includes(`{cluster_id="${CLUSTER}"}`) ||
        query.includes(`cluster_id="${CLUSTER}"}[5m]`);
      if (
        whole &&
        query.startsWith('100 * (1 - sum(node_memory_MemAvailable_bytes')
      )
        return send(res, 200, vector(busy(now).memory, now));
      if (whole && query.startsWith('100 - (avg(rate(node_cpu_seconds_total'))
        return send(res, 200, vector(busy(now).cpu, now));
      if (NOTHING_MEASURED.some((pattern) => pattern.test(query)))
        return send(res, 200, vector(null, now));
    }
    state.note(
      'measurements',
      `${url.pathname} ${query.replace(/[0-9a-f-]{36}/g, ':id').slice(0, 160)}`,
    );
    return send(res, 200, vector(null, now));
  };
}

module.exports = { measurementsHandler };
