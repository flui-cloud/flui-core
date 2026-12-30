import { NotFoundException } from '@nestjs/common';
import { CURRENT_API_KEY_ID } from '../auth/strategies/api-key.strategy';
import { ActionCycleController } from './action-cycle.controller';
import { buildCycle } from './testing/cycle.harness-spec';

const MINE = '0b0c0d0e-0000-4000-8000-000000000001';
const OTHER = '0b0c0d0e-0000-4000-8000-000000000002';

const world = () => {
  const cycle = buildCycle();
  for (const [id, keyId] of [
    [MINE, 'mine'],
    [OTHER, 'other'],
  ]) {
    const row = { id, keyId, ownerUserId: 'u1', action: 'a', status: 'DENIED' };
    cycle.proposals.rows.push({ ...row, sentence: 's', createdAt: new Date() });
    cycle.concessions.rows.push({ ...row, revokedAt: null });
  }
  return { ...cycle, controller: new ActionCycleController(cycle.service) };
};
const asking = (credential: object) =>
  ({
    user: { userId: 'u1', email: 'a@b.c', ...credential },
    headers: {},
    [CURRENT_API_KEY_ID]: 'mine',
  }) as never;
const ids = (rows: { id: string }[]) =>
  rows.map(({ id }) => id).sort((a, b) => a.localeCompare(b));

describe('what a key kept to a part of the installation reads of the requests', () => {
  it.each([
    ['some projects', { projectIds: ['p1'] }],
    ['some applications', { applicationIds: ['a1'] }],
    ['temporary instances', { temporaryInstancesOnly: true }],
    [
      'some projects, of an agent',
      { projectIds: ['p1'], scopes: ['mcp:app:read'] },
    ],
  ])('is what it asked for itself, kept to %s', async (_, limits) => {
    const { controller, concessions } = world();
    const req = asking(limits);
    expect(ids(await controller.listProposals(req))).toEqual([MINE]);
    expect(ids(await controller.listConcessions(req))).toEqual([MINE]);
    await expect(controller.getProposal(req, MINE)).resolves.toMatchObject({
      id: MINE,
    });
    await expect(controller.runningUnder(req, MINE)).resolves.toEqual([]);
    for (const read of [
      () => controller.getProposal(req, OTHER),
      () => controller.runningUnder(req, OTHER),
    ]) {
      await expect(read()).rejects.toBeInstanceOf(NotFoundException);
    }
    await controller.revoke(req, OTHER).catch(() => undefined);
    expect(concessions.rows.map((c) => c.revokedAt)).toEqual([null, null]);
  });

  it('is everything of its owner without a limit', async () => {
    const { controller } = world();
    expect(ids(await controller.listProposals(asking({})))).toEqual([
      MINE,
      OTHER,
    ]);
    expect(ids(await controller.listConcessions(asking({})))).toEqual([
      MINE,
      OTHER,
    ]);
  });
});
