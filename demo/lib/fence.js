'use strict';
const { match } = require('./telemetry');

/**
 * The changes the simulation carries out. Everything else a person or an agent
 * tries is refused with the reason, before Flui sees it: the demo has no real
 * account to keep, no real server to reach and no application to build.
 */
const CHANGES = [
  'POST /auth/login',
  'POST /auth/logout',
  'POST /auth/agent-skill/check-in',
  'PATCH /auth/me',
  'POST /mcp',
  'POST /vnets',
  'DELETE /vnets/:id',
  'POST /vnets/:id/sync',
  'POST /vnets/:id/subnets',
  'DELETE /vnets/:id/subnets/:subnetId',
  'POST /firewalls/cluster/:clusterId/enable',
  'PUT /firewalls/:id/desired-rules',
  'POST /firewalls/:id/reconcile',
  'POST /infrastructure/clusters/:id/reconcile-status',
  'POST /infrastructure/clusters/:clusterId/scaling-groups',
  'POST /infrastructure/clusters/:clusterId/scaling/what-if',
  'POST /infrastructure/clusters/:clusterId/scaling/cost',
  'PATCH /infrastructure/scaling-groups/:id',
  'PATCH /infrastructure/scaling-groups/:id/floor',
  'POST /infrastructure/scaling-groups/:id/retry-purchase',
  'POST /infrastructure/scaling-groups/:id/approve-purchase',
  'POST /infrastructure/scaling-groups/:id/removal-preview',
  'POST /agent/proposals/:id/decide',
];

const RULES = CHANGES.map((c) => c.split(' '));
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

const allowed = (method, path) =>
  READS.has(method) ||
  RULES.some(([verb, pattern]) => verb === method && match(pattern, path));

const REFUSAL = {
  statusCode: 403,
  code: 'NOT_SIMULATED',
  message:
    'This is not part of the simulation. The demo changes networks, firewall rules and servers of a simulated cluster; to do the rest, install Flui on a server of your own: https://flui.cloud/open-source',
};

module.exports = { allowed, REFUSAL, CHANGES };
