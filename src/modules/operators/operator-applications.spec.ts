import { NotFoundException } from '@nestjs/common';
import { In, IsNull } from 'typeorm';
import { OperatorsService } from './operators.service';

jest.mock('@kubernetes/client-node', () => ({}));

const ada = { userId: 'ada' } as never;
const NONE = {} as never;

function bench(key: object, readable: string[] = ['shop', 'docs']) {
  const asked: { where: unknown }[] = [];
  const service = new OperatorsService(
    {
      findOne: ({ where }: { where: { ownerUserId: string } }) =>
        Promise.resolve(where.ownerUserId === 'ada' ? { keyId: 'key' } : null),
    } as never,
    NONE,
    NONE,
    {
      find: (query: { where: unknown }) => {
        asked.push(query);
        return Promise.resolve([
          { id: 'docs', name: 'docs' },
          { id: 'shop', name: 'shop' },
        ]);
      },
    } as never,
    NONE,
    NONE,
    NONE,
    { findById: () => Promise.resolve(key) } as never,
    {
      filterReadable: (_: unknown, rows: { id: string }[]) =>
        Promise.resolve(rows.filter((row) => readable.includes(row.id))),
    } as never,
    NONE,
    NONE,
    NONE,
    NONE,
  );
  return { service, asked };
}

describe('the applications an Operator looks after', () => {
  it('asks for those named and those of its projects, never a deleted one', async () => {
    const b = bench({ applicationIds: ['shop'], projectIds: ['p1'] });
    expect(await b.service.applicationsOf(ada, 'op')).toEqual([
      { id: 'docs', name: 'docs' },
      { id: 'shop', name: 'shop' },
    ]);
    expect(b.asked[0].where).toEqual([
      { id: In(['shop']), deletedAt: IsNull() },
      { projectId: In(['p1']), deletedAt: IsNull() },
    ]);
  });

  it('leaves out what its owner can no longer read', async () => {
    const b = bench({ applicationIds: ['shop'], projectIds: ['p1'] }, ['shop']);
    expect(await b.service.applicationsOf(ada, 'op')).toEqual([
      { id: 'shop', name: 'shop' },
    ]);
  });

  it('is nothing, not everything, when its key names nothing or is gone', async () => {
    for (const key of [{ applicationIds: [], projectIds: null }, null]) {
      const b = bench(key as never);
      expect(await b.service.applicationsOf(ada, 'op')).toEqual([]);
      expect(b.asked).toEqual([]);
    }
  });

  it('is not there for anybody but its owner', async () => {
    const b = bench({ applicationIds: ['shop'], projectIds: null });
    await expect(
      b.service.applicationsOf({ userId: 'bob' } as never, 'op'),
    ).rejects.toThrow(NotFoundException);
  });
});
