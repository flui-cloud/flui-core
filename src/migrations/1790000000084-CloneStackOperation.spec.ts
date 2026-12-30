import { OperationType } from '../modules/infrastructure/servers/entities/infrastructure-operations.entity';
import { migrations } from './index';
import { CloneStackOperation1790000000084 } from './1790000000084-CloneStackOperation';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new CloneStackOperation1790000000084()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('CloneStackOperation1790000000084', () => {
  it('adds the operation of a permanent copy and changes no row', async () => {
    const up = await run('up');
    expect(up).toHaveLength(1);
    expect(up[0]).toContain(
      `ADD VALUE IF NOT EXISTS '${OperationType.CLONE_STACK}'`,
    );
    expect(await run('down')).toEqual([]);
  });

  it('is registered last', () => {
    const names = migrations.map((m) => m.name);
    expect(names.indexOf('CloneStackOperation1790000000084')).toBe(
      names.indexOf('StackInstanceWork1790000000083') + 1,
    );
  });
});
