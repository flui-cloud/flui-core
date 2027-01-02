jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { canResume } from '../utils/can-resume';
import { InstallResumeService, unfinishedOf } from './install-resume.service';

const failed = (over: object = {}) =>
  ({
    id: 'i1',
    userId: 'u1',
    status: CatalogInstallStatus.FAILED,
    applicationIds: ['a1', 'a2'],
    definition: { appType: CatalogAppType.COMPOSED },
    resume: { stoppedAt: 'start', done: ['admin'], tries: 0 },
    ...over,
  }) as never;

function service(
  install: never,
  apps = [ApplicationStatus.RUNNING, ApplicationStatus.RUNNING],
  queued = true,
) {
  const queueAgain = jest.fn().mockResolvedValue(queued);
  return {
    queueAgain,
    self: new InstallResumeService(
      {
        findById: async () => install,
        findStoppedShort: async () => [install],
      } as never,
      {
        findByCatalogInstall: async () => apps.map((status) => ({ status })),
      } as never,
      { queueAgain } as never,
    ),
  };
}

describe('taking up an install that stopped short', () => {
  it('goes on by itself once every application runs, and counts it', async () => {
    const { self, queueAgain } = service(failed());
    await self.resumeReady();
    expect(queueAgain).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'i1' }),
      { stoppedAt: 'start', done: ['admin'], tries: 1 },
      'u1',
    );
  });

  it('waits while one of them is still starting', async () => {
    const { self, queueAgain } = service(failed(), [
      ApplicationStatus.RUNNING,
      ApplicationStatus.PROVISIONING,
    ]);
    await self.resumeReady();
    expect(queueAgain).not.toHaveBeenCalled();
  });

  it('stops trying alone after three times', async () => {
    const { self, queueAgain } = service(
      failed({ resume: { stoppedAt: 'step', done: [], tries: 3 } }),
    );
    await self.resumeReady();
    expect(queueAgain).not.toHaveBeenCalled();
  });

  it('leaves a building block to whoever asked for it', async () => {
    const { self, queueAgain } = service(
      failed({ definition: { appType: CatalogAppType.BUILDING_BLOCK } }),
    );
    await self.resumeReady();
    expect(queueAgain).not.toHaveBeenCalled();
  });

  it('starts counting again when a person asks', async () => {
    const { self, queueAgain } = service(
      failed({ resume: { stoppedAt: 'step', done: ['admin'], tries: 3 } }),
    );
    await self.resume('i1', 'u2');
    expect(queueAgain).toHaveBeenCalledWith(
      expect.anything(),
      { stoppedAt: 'step', done: ['admin'], tries: 0 },
      'u2',
    );
  });

  it('refuses a second request while the first is under way', async () => {
    const { self } = service(failed(), undefined, false);
    await expect(self.resume('i1')).rejects.toThrow('already being finished');
  });

  it('cannot go on from nothing, nor for a restore or a temporary instance', async () => {
    expect(canResume(failed())).toBe(true);
    for (const over of [
      { status: CatalogInstallStatus.RUNNING },
      { applicationIds: [] },
      { restored: { component: 'db' } },
      { stackInstanceId: 's1' },
    ]) {
      expect(canResume(failed(over))).toBe(false);
      const { self, queueAgain } = service(failed(over));
      await expect(self.resume('i1')).rejects.toThrow();
      expect(queueAgain).not.toHaveBeenCalled();
    }
  });

  it('does not wait for an optional component', async () => {
    const install = failed({
      definition: {
        appType: CatalogAppType.COMPOSED,
        manifest: {
          spec: {
            type: CatalogAppType.COMPOSED,
            components: [
              { name: 'web' },
              { name: 'office', when: { option: 'office' } },
            ],
          },
        },
      },
    });
    const queueAgain = jest.fn().mockResolvedValue(true);
    const part = (name: string, status: ApplicationStatus) => ({
      status,
      labels: { 'flui.cloud/composed-component': name },
    });
    const self = new InstallResumeService(
      { findStoppedShort: async () => [install] } as never,
      {
        findByCatalogInstall: async () => [
          part('web', ApplicationStatus.RUNNING),
          part('office', ApplicationStatus.FAILED),
        ],
      } as never,
      { queueAgain } as never,
    );
    await self.resumeReady();
    expect(queueAgain).toHaveBeenCalledTimes(1);
  });

  it('names a step only when one failed, and says whether Flui goes on alone', () => {
    const at = (resume: object) => unfinishedOf(failed({ resume }));
    expect(at({ stoppedAt: 'step', done: ['admin'], tries: 0 })).toBeNull();
    expect(
      at({ stoppedAt: 'step', step: 'admin', done: [], tries: 3 }),
    ).toMatchObject({ step: 'admin', finishesAlone: false });
    expect(at({ stoppedAt: 'start', done: [], tries: 0 })).toMatchObject({
      finishesAlone: true,
    });
  });
});
