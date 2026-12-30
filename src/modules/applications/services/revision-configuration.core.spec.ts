import { getMetadataArgsStorage } from 'typeorm';
import { ApplicationEntity } from '../entities/application.entity';
import {
  CONFIGURATION_FIELDS,
  configurationOf,
  rollbackScope,
} from './revision-configuration.core';
import { ROLLBACK_KEEPS } from './release-gate.core';

/** Columns that say who, where or in what state an application is, not how it is configured. */
const NOT_CONFIGURATION = [
  'id',
  'name',
  'slug',
  'description',
  'clusterId',
  'k8sNamespace',
  'status',
  'reconciliationStatus',
  'lastReconciliationAt',
  'reconciliationError',
  'maintenance',
  'currentRevisionId',
  'imageRef',
  'desiredImageGeneration',
  'desiredBuildId',
  'observedImageRef',
  'userId',
  'ownerKind',
  'ownerRef',
  'systemProtected',
  'autoDeploy',
  'deployOnPush',
  'projectId',
  'stackId',
  'componentName',
  'stackInstanceId',
  'tags',
  'preDeploySnapshotEnabled',
  'preDeploySnapshotPolicy',
  'preDeployRetention',
  'backupDecision',
  'lastDeployedAt',
  'buildPath',
  'workflowRunId',
  'workflowRunUrl',
  'buildStartedAt',
  'lastBuildStatus',
  'lastBuildConclusion',
  'webhookToken',
  'frameworkConfirmed',
  'isFluiManaged',
  'dedicatedNodeName',
  'allowMasterPlacement',
  'createdAt',
  'updatedAt',
  'deletedAt',
  'imageRegistryHost',
  'linesFrom',
];

const app = (over: object = {}) =>
  ({
    env: [{ name: 'A', value: '1' }],
    replicas: 1,
    volumes: [],
    configFiles: [{ path: '/etc/app.conf', content: 'a' }],
    startCommand: null,
    ...over,
  }) as unknown as ApplicationEntity;

describe('the configuration a revision keeps', () => {
  it('covers every column of an application, or says why not', () => {
    const columns = getMetadataArgsStorage()
      .columns.filter((c) => c.target === ApplicationEntity)
      .map((c) => c.propertyName);
    expect(columns.length).toBeGreaterThan(40);
    expect(
      columns.filter(
        (c) =>
          !(CONFIGURATION_FIELDS as string[]).includes(c) &&
          !NOT_CONFIGURATION.includes(c),
      ),
    ).toEqual([]);
  });

  it('keeps nothing of who owns the application or where it runs', () => {
    const kept = configurationOf(
      app({ userId: 'u1', clusterId: 'c1', webhookToken: 't' }),
    );
    expect(Object.keys(kept).sort()).toEqual([...CONFIGURATION_FIELDS].sort());
  });
});

describe('what a rollback says it does', () => {
  it('names what comes back and what stays, and what of that changed since', () => {
    const then = configurationOf(app());
    const now = app({
      env: [{ name: 'A', value: '2' }],
      configFiles: [{ content: 'b', path: '/etc/app.conf' }],
      volumes: null,
    });
    const scope = rollbackScope(now, {
      imageDigest: 'sha256:x',
      configuration: then,
    });
    expect(scope.image).toBe('exact');
    expect(scope.restores).toEqual([
      'image',
      'source settings',
      'variables',
      'resources',
      'number of copies',
    ]);
    expect(scope.changedSince).toEqual(['configuration files']);
  });

  it('does not guess for a version that did not record it', () => {
    expect(rollbackScope(app(), { configuration: null })).toMatchObject({
      image: 'tag',
      changedSince: null,
    });
  });

  it('keeps everything the warning shown beforehand mentions', () => {
    const { keeps } = rollbackScope(app(), { configuration: null });
    for (const kept of [
      'configuration files',
      'start command',
      'volumes',
      'ports',
      'automatic scaling',
      'health check',
    ]) {
      expect(keeps).toContain(kept);
      expect(ROLLBACK_KEEPS.toLowerCase()).toContain(kept);
    }
  });
});
