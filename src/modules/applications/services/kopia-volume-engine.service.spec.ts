jest.mock('@kubernetes/client-node', () => ({}));

import { Logger } from '@nestjs/common';
import {
  backupFailureFrom,
  ProgramFailedError,
} from '../../backups/services/backup-failure.util';
import { KopiaVolumeEngineService } from './kopia-volume-engine.service';

it('keeps the end of the log whole when a Job fails, for the reason may be past what the error quotes', async () => {
  const log = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
  const last = `unable to complete PutBlob(${'a'.repeat(600)}): 503 Service Unavailable`;
  const k8s = {
    applyManifest: async () => undefined,
    deleteResource: async () => undefined,
    getResource: async () => ({
      status: { conditions: [{ type: 'Failed', status: 'True' }] },
    }),
    listResourcesByLabel: async () => [{ metadata: { name: 'pod' } }],
    getPodLogs: async () => `FLUI_KOPIA_CREATED=1\nstarting\n${last}\n`,
  };
  const engine = new KopiaVolumeEngineService(k8s as never, {} as never);
  const failure = await (
    engine as never as { runJob: (args: object) => Promise<string> }
  )
    .runJob({
      kubeconfig: 'kc',
      namespace: 'shop',
      jobName: 'kopia-snap-1',
      labels: {},
      credentials: {},
      manifest: {},
      deadlineSeconds: 1,
    })
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProgramFailedError);
  expect((failure as Error).message.length).toBeLessThan(500);
  expect(backupFailureFrom(failure)).toBe(
    'The backup storage did not answer, so this backup was not finished.',
  );
  expect(log).toHaveBeenCalledWith(expect.stringContaining(last));
  log.mockRestore();
});
