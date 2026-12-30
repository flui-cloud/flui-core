import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { ApplicationsRepository } from './applications.repository';

function setup(builds: string[], images: string[]) {
  const asked: Record<string, unknown[][]> = {};
  const repository = new ApplicationsRepository({
    manager: {
      getRepository: (entity: unknown) => {
        const table = entity === AppBuildEntity ? 'builds' : 'images';
        const rows = table === 'builds' ? builds : images;
        const steps: unknown[][] = (asked[table] = []);
        const qb: Record<string, unknown> = {
          getMany: async () => rows.map((imageRef) => ({ imageRef })),
        };
        for (const step of [
          'where',
          'andWhere',
          'orderBy',
          'addOrderBy',
          'limit',
        ])
          qb[step] = (...args: unknown[]) => {
            steps.push([step, ...args]);
            return qb;
          };
        return { createQueryBuilder: () => qb };
      },
    },
  } as never);
  return { repository, asked };
}

describe('the images built from a branch', () => {
  it('come in the order their builds ran, those with no build on record last', async () => {
    const { repository, asked } = setup(['i:3', 'i:2'], ['i:2', 'i:1']);
    await expect(repository.findBuiltImageRefs('i', 'main')).resolves.toEqual([
      'i:3',
      'i:2',
      'i:1',
    ]);
    expect(asked.builds).toContainEqual([
      'orderBy',
      'LENGTH(b.externalRunId)',
      'DESC',
    ]);
    expect(asked.builds).toContainEqual([
      'addOrderBy',
      'b.externalRunId',
      'DESC',
    ]);
  });

  it('are asked for by branch, wherever they are on record', async () => {
    const { repository, asked } = setup([], []);
    await repository.findBuiltImageRefs('i', 'main');
    expect(asked.builds).toContainEqual([
      'andWhere',
      'b.branch = :branch',
      { branch: 'main' },
    ]);
    expect(asked.images).toContainEqual([
      'andWhere',
      'image.branch = :branch',
      { branch: 'main' },
    ]);
  });
});
