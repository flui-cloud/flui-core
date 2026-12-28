jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  PatchStrategy: { StrategicMergePatch: 'strategic' },
}));

import { NOT_PAUSED } from '../utils/volume-pause-marks';
import { KubernetesService } from './kubernetes.service';

describe('an application that is stopped or started', () => {
  it.each([0, 3])(
    'is not started again by a copy that had it paused: %s',
    async (replicas) => {
      const patch = jest.fn(async () => undefined);
      const service = Object.create(KubernetesService.prototype);
      Object.assign(service, {
        objectApi: () => ({ patch }),
        logger: { log: jest.fn() },
      });
      await service.scaleWorkload('kc', 'Deployment', 'ns', 'web', replicas);
      const [[sent]] = patch.mock.calls as unknown as [[unknown]];
      expect(sent).toEqual({
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name: 'web', namespace: 'ns', ...NOT_PAUSED },
        spec: { replicas },
      });
    },
  );
});
