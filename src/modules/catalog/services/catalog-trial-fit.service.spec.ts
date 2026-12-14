import { ForbiddenException } from '@nestjs/common';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import { CatalogTrialFitService } from './catalog-trial-fit.service';
import { SANDBOX_DOES_NOT_FIT_CODE } from '../../sandbox/constants/sandbox-install-fit';
import type { TrialRoom } from '../../sandbox/constants/sandbox-install-fit';

const room = (over: Partial<TrialRoom> = {}): TrialRoom => ({
  cpuRequest: { hard: '100m', used: '0' },
  cpuLimit: { hard: '1500m', used: '300m' },
  memoryRequest: { hard: '256Mi', used: '0' },
  memoryLimit: { hard: '1Gi', used: '256Mi' },
  storage: { hard: '8Gi', used: '0' },
  pods: { hard: '12', used: '1' },
  volumes: { hard: '8', used: '0' },
  volumeMax: '8Gi',
  ...over,
});

const codeServer = {
  name: 'code-server',
  manifest: {
    spec: {
      type: CatalogAppType.STANDALONE,
      resources: { requests: { memory: '256Mi' } },
      scaling: { horizontal: { enabled: false } },
      volumes: [{ name: 'home', mountPath: '/home/coder', size: '10Gi' }],
    },
  },
} as never;

const clusterAnswer = {
  canDeploy: true,
  reason: null,
  reasonMessage: null,
  profile: null,
  required: { cpu: '100m', memory: '512Mi' },
  available: { cpu: '7', memory: '20Gi' },
  total: { cpu: '8', memory: '24Gi' },
  used: { cpu: '1', memory: '4Gi' },
  autoscalingEnabled: true,
  actuation: 'alert_only_unsized',
  placement: { verdict: 'fits' },
} as never;

function serviceWith(reader: { roomFor: jest.Mock } | null) {
  const moduleRef = {
    get: jest.fn(() => {
      if (!reader) throw new Error('no sandbox module');
      return reader;
    }),
  };
  return new CatalogTrialFitService(moduleRef as never);
}

describe('a guest catalog install against their trial space', () => {
  it('refuses before the install starts, with a code the interface reads as a refusal', async () => {
    const service = serviceWith({ roomFor: jest.fn(async () => room()) });
    const refused = service.assertFits('guest', codeServer, {});
    await expect(refused).rejects.toBeInstanceOf(ForbiddenException);
    await expect(refused).rejects.toMatchObject({
      response: {
        code: SANDBOX_DOES_NOT_FIT_CODE,
        message: expect.stringContaining('needs a 10 GiB volume'),
      },
    });
  });

  it('does not block an install when the space cannot be asked', async () => {
    await expect(
      serviceWith(null).assertFits('guest', codeServer, {}),
    ).resolves.toBeUndefined();
  });

  it('answers the wizard from the space, never from the machines under it', async () => {
    const service = serviceWith({ roomFor: jest.fn(async () => room()) });
    const answer = await service.preview(
      'guest',
      codeServer,
      {} as never,
      clusterAnswer,
    );
    expect(answer).toMatchObject({
      canDeploy: false,
      reason: 'insufficient_resources',
      reasonMessage: expect.stringContaining('holds at most 8 GiB'),
      total: { cpu: '1500m', memory: '1Gi' },
      used: { cpu: '300m', memory: '256Mi' },
      available: { cpu: '1200m', memory: '768Mi' },
      autoscalingEnabled: false,
      placement: null,
    });
  });
});
