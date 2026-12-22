import { ApiError } from './api-client';
import {
  InstallationReleasePlan,
  InstallationReleaseResult,
  DestinationReleasePlan,
  classifyPlanFailure,
  controlClusterMismatch,
  releaseAccess,
  releaseFailures,
  resolveBackupChoice,
} from './installation-release';
import {
  renderDestinationResult,
  renderReleasePlan,
  renderReleaseResult,
} from './installation-release-render';

const destination = (
  over: Partial<DestinationReleasePlan> = {},
): DestinationReleasePlan => ({
  destinationId: 'd-1',
  name: 'hetzner-backups',
  provider: 'hetzner_object_storage' as never,
  bucket: 'flui-backups-abcdef123456',
  pathPrefix: 'flui/c-1',
  provisionedByFlui: true,
  refusal: null,
  backups: 12,
  platformBackups: 2,
  policies: 3,
  objects: 340,
  bytes: 1536,
  bucketCreatedByFlui: true,
  bucketGoes: true,
  bucketKeptBecause: null,
  error: null,
  ...over,
});

const plan = (
  over: Partial<InstallationReleasePlan> = {},
): InstallationReleasePlan => ({
  controlCluster: { id: 'c-1', name: 'control' },
  clusters: [
    {
      clusterId: 'c-1',
      clusterName: 'control',
      clusterType: 'control',
      status: 'ready',
      gone: false,
      zones: [
        {
          zoneName: 'example.com',
          assigned: true,
          wildcard: {
            fqdn: '*.control.example.com',
            status: 'published',
            actualValue: '10.0.0.1',
          },
          withdraw: [
            { fqdn: 'grafana.example.com', type: 'A', values: ['10.0.0.1'] },
          ],
          kept: [
            {
              fqdn: 'blog.example.com',
              type: 'A',
              values: ['203.0.113.9'],
              reason: 'points_elsewhere',
            },
          ],
          error: null,
        },
      ],
    },
    {
      clusterId: 'c-old',
      clusterName: 'old-control',
      clusterType: 'control',
      status: 'deleted',
      gone: true,
      zones: [
        {
          zoneName: 'example.com',
          assigned: true,
          wildcard: null,
          withdraw: [
            { fqdn: 'api.example.com', type: 'A', values: ['10.9.9.9'] },
          ],
          kept: [],
          error: null,
        },
      ],
    },
  ],
  destinations: [destination()],
  ...over,
});

describe('releasing what an installation published, read by a person', () => {
  it('lists every record to withdraw per cluster and says which ones stay', () => {
    const text = renderReleasePlan(plan()).join('\n');

    expect(text).toContain('control (this control cluster)');
    expect(text).toContain('withdraw  *.control.example.com  A  10.0.0.1');
    expect(text).toContain('withdraw  grafana.example.com  A  10.0.0.1');
    expect(text).toContain(
      'keep      blog.example.com points elsewhere now, left as it is',
    );
    expect(text).toContain('old-control (already deleted)');
    expect(text).toContain('withdraw  api.example.com  A  10.9.9.9');
  });

  it('says what the backups are and whether the bucket goes', () => {
    const text = renderReleasePlan(plan()).join('\n');

    expect(text).toContain(
      'hetzner-backups  (bucket flui-backups-abcdef123456, folder flui/c-1)',
    );
    expect(text).toContain(
      '12 backups, 2 of them backups of this installation itself',
    );
    expect(text).toContain('340 files, 1.5 KiB in the folder');
    expect(text).toContain('the bucket goes too once the folder is empty');
  });

  it('says why a bucket stays and leaves a bucket somebody connected alone', () => {
    const text = renderReleasePlan(
      plan({
        destinations: [
          destination({
            bucketGoes: false,
            bucketKeptBecause: 'used_by_another_destination',
          }),
          destination({
            name: 'mine',
            bucket: 'company-backups',
            refusal: 'Flui did not provision the destination mine',
          }),
        ],
      }),
    ).join('\n');

    expect(text).toContain(
      'the bucket stays: another destination still uses it',
    );
    expect(text).toContain(
      'connected by you: left as it is whatever you choose',
    );
  });

  it('says so when there is nothing to withdraw and no backups', () => {
    const text = renderReleasePlan(
      plan({ clusters: [], destinations: [] }),
    ).join('\n');

    expect(text).toContain('none to withdraw');
    expect(text).toContain('Backups in destinations');
    expect(text).not.toMatch(/kubernetes|helm|pvc|ingress/i);
  });

  it('names a zone it could not read', () => {
    const p = plan();
    p.clusters[0].zones[0].error = 'provider timeout';

    expect(renderReleasePlan(p).join('\n')).toContain(
      'example.com: could not be read (provider timeout)',
    );
  });
});

describe('what happens to the backups', () => {
  const base = {
    deleteFlag: false,
    keepFlag: false,
    interactive: false,
    releasable: 1,
  };

  it('follows the flag that was passed', () => {
    expect(resolveBackupChoice({ ...base, deleteFlag: true }).kind).toBe(
      'delete',
    );
    expect(resolveBackupChoice({ ...base, keepFlag: true }).kind).toBe('keep');
  });

  it('asks a person at a terminal', () => {
    expect(resolveBackupChoice({ ...base, interactive: true }).kind).toBe(
      'ask',
    );
  });

  it('stops a script that did not say, naming both flags', () => {
    const choice = resolveBackupChoice(base);

    expect(choice.kind).toBe('refuse');
    const message = (choice as { message: string }).message;
    expect(message).toContain('--delete-backups');
    expect(message).toContain('--keep-backups');
  });

  it('has nothing to decide when Flui provisioned no destination', () => {
    expect(resolveBackupChoice({ ...base, releasable: 0 }).kind).toBe('keep');
  });

  it('refuses both flags at once', () => {
    expect(
      resolveBackupChoice({ ...base, deleteFlag: true, keepFlag: true }).kind,
    ).toBe('refuse');
  });
});

describe('reaching the API that can release', () => {
  const config = (url: string | null, key: string | null) => ({
    getApiUrl: () => url,
    getApiKey: () => key,
  });

  it('is ready with an address and a sign-in', () => {
    expect(releaseAccess(config('https://api.example/api/v1', 'k')).kind).toBe(
      'ready',
    );
  });

  it('warns when there is no address or no sign-in', () => {
    const noUrl = releaseAccess(config(null, 'k'));
    const noKey = releaseAccess(config('https://api.example/api/v1', null));

    expect(noUrl.kind).toBe('unavailable');
    expect(noKey.kind).toBe('unavailable');
    expect((noKey as { warning: string }).warning).toContain('flui auth login');
  });

  it('carries on past an API that does not answer or predates the step', () => {
    expect(
      classifyPlanFailure(new ApiError('timeout'), 'https://api').kind,
    ).toBe('continue');
    expect(
      classifyPlanFailure(new ApiError('not found', 404), 'https://api').kind,
    ).toBe('continue');
  });

  it('stops on an API that answers no, pointing at --skip-release', () => {
    for (const status of [401, 403, 500]) {
      const failure = classifyPlanFailure(
        new ApiError('no', status),
        'https://api',
      );
      expect(failure.kind).toBe('stop');
      expect((failure as { message: string }).message).toContain(
        '--skip-release',
      );
    }
    expect(
      (
        classifyPlanFailure(new ApiError('no', 403), 'https://api') as {
          message: string;
        }
      ).message,
    ).toContain('Owner role');
  });

  it('refuses an API that runs on another control cluster', () => {
    const local = { id: 'c-1', name: 'control' };

    expect(controlClusterMismatch(plan(), local, 'https://api')).toBeNull();
    expect(
      controlClusterMismatch(
        plan({ controlCluster: { id: 'c-2', name: 'staging' } }),
        local,
        'https://api',
      ),
    ).toContain('belongs to the installation on staging, not to control');
    expect(
      controlClusterMismatch(
        plan({ controlCluster: null }),
        local,
        'https://api',
      ),
    ).toContain('does not name the control cluster');
  });
});

describe('what the release did', () => {
  const result = (
    over: Partial<InstallationReleaseResult> = {},
  ): InstallationReleaseResult => ({
    dns: {
      withdrawn: [
        { fqdn: '*.control.example.com', type: 'A', values: ['10.0.0.1'] },
      ],
      failed: [],
      kept: [],
    },
    backups: { deleted: false, destinations: [], kept: [] },
    ...over,
  });

  it('says the backups were kept', () => {
    const text = renderReleaseResult(result()).join('\n');

    expect(text).toContain('DNS: 1 record withdrawn');
    expect(text).toContain('Backups: kept, as asked');
    expect(releaseFailures(result())).toBe(0);
  });

  it('reports each destination and every failure', () => {
    const r = result({
      dns: {
        withdrawn: [],
        failed: [{ fqdn: 'grafana.example.com', type: 'A', error: 'refused' }],
        kept: [
          {
            fqdn: 'blog.example.com',
            type: 'A',
            values: ['203.0.113.9'],
            reason: 'points_elsewhere',
          },
        ],
      },
      backups: {
        deleted: true,
        destinations: [
          {
            destinationId: 'd-1',
            name: 'hetzner-backups',
            bucket: 'flui-backups-abcdef123456',
            pathPrefix: 'flui/c-1',
            objectsDeleted: 340,
            bucketDeleted: true,
            bucketKeptBecause: null,
            policiesRemoved: 3,
            protectionsStopped: 1,
            backupsForgotten: 12,
            destinationRemoved: true,
            error: null,
          },
          {
            destinationId: 'd-2',
            name: 'scaleway-backups',
            bucket: 'flui-backups-abcdef123456',
            pathPrefix: 'flui/c-1',
            objectsDeleted: 0,
            bucketDeleted: false,
            bucketKeptBecause: null,
            policiesRemoved: 0,
            protectionsStopped: 0,
            backupsForgotten: 0,
            destinationRemoved: false,
            error: 'storage down',
          },
        ],
        kept: [
          {
            destinationId: 'd-3',
            name: 'mine',
            bucket: 'company-backups',
            reason: 'Flui did not provision it',
          },
        ],
      },
    });

    const text = renderReleaseResult(r).join('\n');

    expect(text).toContain('could not withdraw grafana.example.com A: refused');
    expect(text).toContain('left blog.example.com: it points elsewhere now');
    expect(text).toContain(
      'hetzner-backups: 340 files deleted, bucket flui-backups-abcdef123456 deleted',
    );
    expect(text).toContain('scaleway-backups: not deleted (storage down)');
    expect(text).toContain('mine: left as it is (bucket company-backups)');
    expect(releaseFailures(r)).toBe(2);
  });
  it('says a bucket that was already gone instead of a failure', () => {
    expect(
      renderDestinationResult({
        destinationId: 'd-1',
        name: 'hetzner-backups',
        bucket: 'flui-backups-abcdef123456',
        pathPrefix: 'flui/c-1',
        objectsDeleted: 0,
        bucketDeleted: false,
        bucketKeptBecause: null,
        bucketAlreadyGone: true,
        policiesRemoved: 1,
        protectionsStopped: 0,
        backupsForgotten: 2,
        destinationRemoved: true,
        error: null,
      }),
    ).toBe(
      '  hetzner-backups: bucket flui-backups-abcdef123456 was already gone, nothing left to delete',
    );
  });
});
