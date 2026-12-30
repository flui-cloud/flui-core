jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ApplicationEntity } from '../../applications/entities/application.entity';
import { CopyRowsService } from './copy-rows.service';

const saved = async (
  clusterId: string,
  userId: string | null,
  { allowed = false, mayUseMaster = jest.fn(async () => true) } = {},
) => {
  const written: ApplicationEntity[] = [];
  const manager = {
    find: async (entity: unknown) =>
      entity === ApplicationEntity ? [{ id: 'source', userId: 'owner' }] : [],
    save: async (entity: unknown, rows: ApplicationEntity[]) => {
      if (entity === ApplicationEntity) written.push(...rows);
    },
  };
  const rows = new CopyRowsService(
    {
      transaction: (work: (m: unknown) => unknown) => work(manager),
    } as never,
    { mayUseMaster } as never,
  );
  await rows.save(
    {
      source: { clusterId: 'c1' },
      installs: [],
      components: [{ applicationId: 'source' }],
    } as never,
    {
      installs: [],
      components: [
        {
          application: { id: 'copy', allowMasterPlacement: allowed },
          sourceApplicationId: 'source',
          component: { source: { install: null } },
          jobs: [],
        },
      ],
    } as never,
    { clusterId, projectId: 'p1' } as never,
    { stackInstanceId: 'i1', userId },
    async () => undefined,
  );
  return written[0];
};

describe('whose an application of a copy is, and so whose access downloads its image', () => {
  it('stays with the owner of the original on the same cluster', async () => {
    expect((await saved('c1', 'ann')).userId).toBe('owner');
  });

  it('is of whoever asks for it on another cluster, and of nobody rather than of the owner', async () => {
    expect((await saved('c2', 'ann')).userId).toBe('ann');
    expect((await saved('c2', null)).userId).toBeNull();
  });
});

describe('a copy of what was let onto the server of Flui', () => {
  it.each([true, false])(
    'goes there only when the cluster it goes to has no other: %s',
    async (alone) => {
      const mayUseMaster = jest.fn(async () => alone);
      const copy = await saved('c2', 'ann', { allowed: true, mayUseMaster });
      expect(copy.allowMasterPlacement).toBe(alone);
      expect(mayUseMaster).toHaveBeenCalledWith('c2', 'ann');
    },
  );

  it('is not let there when the original was not', async () => {
    expect((await saved('c2', 'ann')).allowMasterPlacement).toBe(false);
  });
});
