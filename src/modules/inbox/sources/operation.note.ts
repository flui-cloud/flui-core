import { INBOX_KIND, INBOX_STATE, InboxNote } from '../inbox.core';

/** An operation as the sweep reads it, one row for each person it is told to. */
export interface EndedOperation {
  id: string;
  recipientUserId: string;
  /** Whether the person started it, rather than owning what it was about. */
  own: boolean;
  operationType: string | null;
  status: 'COMPLETED' | 'FAILED';
  resourceName: string | null;
  resourceType: string | null;
  applicationId: string | null;
  applicationName: string | null;
  applicationThere: boolean;
  clusterId: string | null;
  errorMessage: string | null;
  createdAt: Date;
  endedAt: Date;
}

const WHAT: Record<string, string> = {
  create_server: 'server creation',
  delete_server: 'server deletion',
  create_cluster: 'cluster creation',
  delete_cluster: 'cluster deletion',
  reinstall_cluster: 'cluster reinstall',
  add_worker: 'adding a server',
  remove_worker: 'removing a server',
  scale_node: 'server resize',
  expand_shared_volume: 'storage expansion',
  start_cluster: 'cluster start',
  stop_cluster: 'cluster stop',
  build_application: 'build',
  clear_build_cache: 'build cache cleanup',
  deploy_application: 'deploy',
  update_application: 'update',
  delete_application: 'deletion',
  rollback_application: 'rollback',
  install_catalog_app: 'installation',
  uninstall_catalog_app: 'removal',
  run_backup_job: 'backup',
  replicate_backup: 'backup copy',
  run_restore_job: 'restore',
  restore_preview: 'restore preview',
  app_snapshot_create: 'snapshot',
  app_snapshot_delete: 'snapshot deletion',
  app_snapshot_restore: 'snapshot restore',
  app_volume_swap: 'storage swap',
  app_backup_create: 'backup',
  migrate_database: 'database move',
  activate_database_ha: 'database high availability',
  migrate_application: 'move',
  migrate_full_app: 'move',
  update_platform: 'Flui update',
};

/** Shorter than this and the person was still looking at the page. */
const WATCHED_MS = 30_000;

export function operationNote(op: EndedOperation): InboxNote {
  const failed = op.status === 'FAILED';
  const type = op.operationType ?? '';
  const what = WHAT[type] ?? (type.replaceAll('_', ' ') || 'operation');
  const name = op.applicationName ?? op.resourceName;
  const outcome = failed ? 'failed' : 'finished';
  return {
    recipientUserId: op.recipientUserId,
    topicKey: `operation:${op.id}`,
    kind: INBOX_KIND.OPERATION,
    state: failed ? INBOX_STATE.FAILED : INBOX_STATE.DONE,
    tone: failed ? 'error' : 'success',
    round: op.endedAt,
    at: op.endedAt,
    title: name
      ? `${name}: ${what} ${outcome}`
      : `${what[0].toUpperCase()}${what.slice(1)} ${outcome}`,
    body: failed ? op.errorMessage : null,
    quiet:
      !failed &&
      op.own &&
      op.endedAt.getTime() - op.createdAt.getTime() < WATCHED_MS,
    ...linkOf(op),
    applicationId: op.applicationId,
    clusterId: op.clusterId,
  };
}

function linkOf(op: EndedOperation): Pick<InboxNote, 'link' | 'linkLabel'> {
  if (op.applicationId && op.applicationThere) {
    return {
      link: `/apps/applications/${op.applicationId}`,
      linkLabel: 'View application',
    };
  }
  if (op.clusterId && op.operationType !== 'delete_cluster') {
    return { link: `/cluster/${op.clusterId}`, linkLabel: 'View cluster' };
  }
  return {};
}
