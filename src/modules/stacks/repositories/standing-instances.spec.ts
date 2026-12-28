import { askAllToGo } from './standing-instances';

describe('asking several instances to go', () => {
  const rows = () => {
    const asked: unknown[] = [];
    const update = async (where: { id: string }) => {
      asked.push(where.id);
      return { affected: where.id === 'b' ? 0 : 1 };
    };
    return { asked, repository: { update } as never };
  };

  it('takes them one by one in the same order, whatever order they come in', async () => {
    for (const given of [
      ['c', 'a', 'b'],
      ['b', 'c', 'a'],
    ]) {
      const { asked, repository } = rows();
      await askAllToGo(repository, given);
      expect(asked).toEqual(['a', 'b', 'c']);
    }
  });

  it('counts only those that were not leaving already', async () => {
    expect(await askAllToGo(rows().repository, ['a', 'b', 'c'])).toBe(2);
  });
});
