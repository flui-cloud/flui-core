jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ApplicationEntity } from '../../applications/entities/application.entity';
import { CopyRowsService } from './copy-rows.service';

const saved = async (clusterId: string, userId: string | null) => {
  const written: ApplicationEntity[] = [];
  const manager = {
    find: async (entity: unknown) =>
      entity === ApplicationEntity ? [{ id: 'source', userId: 'owner' }] : [],
    save: async (entity: unknown, rows: ApplicationEntity[]) => {
      if (entity === ApplicationEntity) written.push(...rows);
    },
  };
  const rows = new CopyRowsService({
    transaction: (work: (m: unknown) => unknown) => work(manager),
  } as never);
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
          application: { id: 'copy' },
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
  return written[0].userId;
};

describe('whose an application of a copy is, and so whose access downloads its image', () => {
  it('stays with the owner of the original on the same cluster', async () => {
    expect(await saved('c1', 'ann')).toBe('owner');
  });

  it('is of whoever asks for it on another cluster, and of nobody rather than of the owner', async () => {
    expect(await saved('c2', 'ann')).toBe('ann');
    expect(await saved('c2', null)).toBeNull();
  });
});
