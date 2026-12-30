jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationDeployProcessor } from './application-deploy.processor';

const pod = (restartCount: number, state: object, ready = false) => ({
  metadata: { name: 'db-0' },
  status: {
    phase: 'Pending',
    initContainerStatuses: [{ name: 'restore', ready, restartCount, state }],
    containerStatuses: [
      {
        name: 'db',
        ready: false,
        restartCount: 0,
        state: { waiting: { reason: 'PodInitializing' } },
      },
    ],
  },
});

const wait = (pods: unknown[], restored: boolean) => {
  const proc = Object.create(ApplicationDeployProcessor.prototype);
  Object.assign(proc, {
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    deployConfig: {
      getImageDownloadGraceMs: () => 1,
      getReadinessTimeoutMs: () => 1,
    },
    kubernetesService: {
      waitForReady: jest.fn().mockRejectedValue(new Error('Timeout waiting')),
      listPodsByLabel: jest.fn().mockResolvedValue(pods),
    },
  });
  return proc.waitForAllReady(
    'kc',
    { id: 'app-1', slug: 'db', volumes: [{}], k8sNamespace: 'p-1' },
    [{ kind: 'StatefulSet', name: 'db' }],
    { restored },
  );
};

describe('a database made from a backup that is still being laid down when the wait ends', () => {
  it('is declared, and followed by the restore instead of holding up every other deploy', async () => {
    expect(await wait([pod(0, { running: {} })], true)).toBe(
      ApplicationStatus.DEGRADED,
    );
  });

  it('is still at work when only what runs beside it started over', async () => {
    const laying = pod(0, { running: {} });
    laying.status.containerStatuses.push({
      name: 'flui-binlog-shipper',
      ready: true,
      restartCount: 5,
      state: { waiting: { reason: 'CrashLoopBackOff' } },
    });
    expect(await wait([laying], true)).toBe(ApplicationStatus.DEGRADED);
  });

  it.each<[string, unknown[], boolean]>([
    ['starts over and over', [pod(2, { running: {} })], true],
    ['is not running at all', [pod(0, { waiting: {} })], true],
    ['was not made from a backup', [pod(0, { running: {} })], false],
  ])('fails when it %s', async (_what, pods, restored) => {
    await expect(wait(pods, restored)).rejects.toThrow('Timeout waiting');
  });
});
