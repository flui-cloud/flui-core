import { HttpVerb, routeMatches } from './sandbox-fence-core';

export interface SandboxRefusedRule {
  verbs: HttpVerb[];
  /** Route pattern, matched against the route the request reached. */
  pattern: string;
  why: string;
}

const STORAGE =
  "It reaches the installation's own backup storage, which other guests share.";

const MODELS =
  'The installation pays for the models its applications use, so a guest has none to give.';

/**
 * Routes under a guest's own application that `/applications/:id/**` would
 * otherwise admit, and that must not be: most read, write or delete in the
 * installation's backup storage, or arm a backup that would write there. The
 * guest's own copies stay open: a dump streamed to them, a restore from one,
 * and volume copies kept in their space.
 */
export const SANDBOX_REFUSED: SandboxRefusedRule[] = [
  {
    verbs: ['GET'],
    pattern: '/applications/:id/volume-backups/:backupId/files',
    why: STORAGE,
  },
  {
    verbs: ['POST'],
    pattern: '/applications/:id/volume-backups/:backupId/restore',
    why: STORAGE,
  },
  {
    verbs: ['POST'],
    pattern: '/applications/:id/volume-backups/:backupId/restore-files',
    why: STORAGE,
  },
  {
    verbs: ['DELETE'],
    pattern: '/applications/:id/volume-backups/:backupId',
    why: STORAGE,
  },
  { verbs: ['POST'], pattern: '/applications/:id/backups', why: STORAGE },
  {
    verbs: ['DELETE'],
    pattern: '/applications/:id/backups/:exportId',
    why: STORAGE,
  },
  {
    verbs: ['PUT'],
    pattern: '/applications/:id/backup-before-deploy',
    why: STORAGE,
  },
  {
    verbs: ['PUT'],
    pattern: '/applications/:id/backup-decision',
    why: STORAGE,
  },
  {
    verbs: ['POST'],
    pattern: '/applications/:id/db-pitr/restore',
    why: STORAGE,
  },
  {
    verbs: ['GET', 'POST'],
    pattern: '/applications/:id/promote/:sourceId',
    why: 'A guest may look at applications the trial only shows, and this would hand over their image.',
  },
  {
    verbs: ['GET', 'PUT', 'DELETE'],
    pattern: '/applications/:id/model-access',
    why: MODELS,
  },
  {
    verbs: ['POST'],
    pattern: '/applications/:id/model-access/key',
    why: MODELS,
  },
  {
    verbs: ['GET'],
    pattern: '/applications/:id/model-access/usage',
    why: MODELS,
  },
];

export function isSandboxRefused(
  verb: string,
  path: string,
  route = false,
): boolean {
  return SANDBOX_REFUSED.some(
    (rule) =>
      rule.verbs.includes(verb.toUpperCase() as HttpVerb) &&
      routeMatches(rule.pattern, path, route),
  );
}
