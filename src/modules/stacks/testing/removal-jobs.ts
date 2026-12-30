import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { ID, type RemovalRows, type Row } from './removal-rows';
import { type Outside, type Thing } from './removal-outside';

/** What removes applications and installs, in its own time. */
export function removalJobs(rows: RemovalRows, outside: Outside) {
  const deploys = {
    deleteApplication: async (
      id: string,
      _by: unknown,
      shown: Row,
    ): Promise<{ errorMessage?: string }> => {
      outside.allowed.push(shown.services);
      await rows.applications.update({ id }, { status: 'deleting' });
      return {};
    },
  };
  const installer = {
    uninstall: async (id: string, _by: unknown, shown: Row) => {
      outside.allowed.push(shown.services);
      await rows.installs.update(
        { id },
        { status: CatalogInstallStatus.UNINSTALLING },
      );
      const [install] = await rows.installs.find({ where: { id } });
      for (const part of install.applicationIds) {
        await rows.applications.update({ id: part }, { status: 'deleting' });
      }
      return { operation: {} };
    },
  };

  const endApplications = async (reachable: boolean, gone: boolean) => {
    for (const row of await rows.applications.find()) {
      if (row.status !== 'deleting' || row.deletedAt) continue;
      if (!gone) {
        if (!reachable) continue;
        const own = (t: Thing) => t.metadata.labels?.['flui-app-id'] === row.id;
        // A pod that has a volume keeps it, also once its program is over.
        const held = new Set(
          outside.things.flatMap((t) => (t.kind === 'Pod' ? t.spec?.has : [])),
        );
        outside.things = outside.things.filter(
          (t) =>
            !own(t) || outside.stuck.has(t.kind) || held.has(t.metadata.name),
        );
        if (outside.things.some(own)) continue;
      }
      await rows.endpoints.delete({ applicationId: row.id });
      await rows.applications.update({ id: row.id }, { deletedAt: new Date() });
    }
  };
  const endInstalls = async () => {
    const live = new Set(
      (await rows.applications.find())
        .filter((a) => !a.deletedAt)
        .map((a) => a.id),
    );
    for (const row of await rows.installs.find()) {
      if (row.status !== CatalogInstallStatus.UNINSTALLING || row.deletedAt)
        continue;
      if (row.applicationIds.some((id: string) => live.has(id))) continue;
      await rows.installs.update({ id: row.id }, { deletedAt: new Date() });
    }
  };
  /** What a job started goes after it. */
  const endPods = () => {
    const jobs = outside.things.filter((t) => t.kind === 'Job');
    outside.things = outside.things.filter(
      ({ metadata, spec }) =>
        !spec?.startedBy ||
        jobs.some(
          (job) =>
            job.metadata.name === spec.startedBy &&
            job.metadata.namespace === metadata.namespace,
        ),
    );
  };
  const endSpaces = () => {
    for (const space of outside.things.filter(
      (t) => t.metadata.deletionTimestamp,
    )) {
      const { name } = space.metadata;
      outside.things = outside.things.filter(
        (t) =>
          t !== space &&
          t.metadata.namespace !== name &&
          !(
            t.spec?.claimRef?.namespace === name &&
            t.spec.persistentVolumeReclaimPolicy === 'Delete'
          ),
      );
    }
  };

  /** What jobs and the cluster do in their own time between two passes. */
  const settle = async () => {
    const reachable = !outside.down.has('cluster');
    const { status } = (
      await rows.clusters.find({ where: { id: ID.cluster } })
    )[0];
    const gone = ['deleted', 'lost'].includes(status);
    if (reachable) endPods();
    await endApplications(reachable, gone);
    await endInstalls();
    if (!reachable || outside.stuck.has('Namespace')) return;
    endSpaces();
  };

  return { deploys, installer, settle };
}
