jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { CrashDiagnosesController } from './crash-diagnoses.controller';

const FROM = new Date('2026-01-02T00:00:00Z');
const at = (from: Date | null, createdAt: string) => {
  const entry = {
    id: 'd',
    applicationId: 'app-1',
    createdAt: new Date(createdAt),
  };
  const findByApplication = jest.fn(async () => [entry]);
  const controller = new CrashDiagnosesController(
    { findById: async () => entry, findByApplication } as never,
    {} as never,
    { linesFrom: async () => from } as never,
  );
  return { controller, findByApplication };
};

describe('a crash of a database that held data as it is in the original', () => {
  it('is not shown when it is from then, alone or in the list', async () => {
    const { controller, findByApplication } = at(FROM, '2026-01-01T00:00:00Z');
    await expect(controller.getOne('app-1', 'd')).rejects.toThrow('not found');
    await expect(controller.dismiss('app-1', 'd')).rejects.toThrow('not found');
    await expect(
      controller.apply('app-1', 'd', { headers: {} } as never),
    ).rejects.toThrow('not found');
    await controller.list('app-1');
    expect(findByApplication).toHaveBeenCalledWith(
      'app-1',
      expect.objectContaining({ from: FROM }),
    );
  });

  it('is shown when it is from later, and always for any other application', async () => {
    const later = at(FROM, '2026-01-03T00:00:00Z').controller;
    await expect(later.getOne('app-1', 'd')).resolves.toMatchObject({
      id: 'd',
    });
    const other = at(null, '2026-01-01T00:00:00Z').controller;
    await expect(other.getOne('app-1', 'd')).resolves.toMatchObject({
      id: 'd',
    });
  });
});
