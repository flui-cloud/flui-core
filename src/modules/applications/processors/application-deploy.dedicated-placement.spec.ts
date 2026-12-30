jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { ApplicationDeployProcessor } from './application-deploy.processor';
import { saysNoWorker } from '../utils/no-worker.util';

const place = (app: object, clusterType: string, worker: string | null) => {
  const update = jest.fn(async (_id: string, patch: object) => ({
    ...app,
    ...patch,
  }));
  const placed = (
    ApplicationDeployProcessor.prototype as unknown as {
      ensureDedicatedPlacement(app: object): Promise<object>;
    }
  ).ensureDedicatedPlacement.call(
    {
      logger: { warn: () => undefined },
      dedicatedPlacement: { selectBestWorker: async () => worker },
      applicationsRepository: { update },
      clusterRepository: { findOne: async () => ({ name: 'c', clusterType }) },
    },
    app,
  );
  return { placed, update };
};
const pg = { id: 'pg', slug: 'pg-1', persistenceScope: 'dedicated' };

describe('where a database goes on a cluster of one server', () => {
  it('is refused where Flui runs, in words its code can be read back from', async () => {
    const error = await place(pg, 'control', null).placed.catch((e) => e);
    expect(error.getResponse()).toEqual({
      code: 'NO_WORKER_FOR_DEDICATED_APP',
      message:
        'App "pg-1" uses dedicated (node-local) storage, which must run on a worker node, but this cluster has none. ' +
        'Add a server to the cluster, or redeploy with --allow-master to place it on the control-plane node.',
    });
    expect(saysNoWorker(`PostgreSQL did not start: ${error.message}`)).toBe(
      true,
    );
    expect(saysNoWorker('PostgreSQL did not start: timed out')).toBe(false);
    expect(saysNoWorker(null)).toBe(false);
  });

  it('is let through where Flui runs once somebody agreed', async () => {
    const app = { ...pg, allowMasterPlacement: true };
    const { placed, update } = place(app, 'control', null);
    expect(await placed).toBe(app);
    expect(update).not.toHaveBeenCalled();
  });

  it('needs nobody to agree on a workload cluster', async () => {
    const { placed } = place(pg, 'workload', null);
    expect(await placed).toMatchObject({ allowMasterPlacement: true });
  });
});
