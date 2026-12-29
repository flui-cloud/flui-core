import { ServiceUnavailableException } from '@nestjs/common';
import { WorkspacesService } from './workspaces.service';

jest.mock('@kubernetes/client-node', () => ({}));

const ADA = { userId: 'ada' } as never;
const at = '2026-12-28T20:00:00.000Z';

function bench(resting: boolean) {
  let terminals = [
    { name: 'claude', attached: true },
    { name: 'main', attached: false },
  ];
  const row = {
    id: 'w',
    name: 'Shop',
    status: 'running',
    lastUsedAt: new Date(at),
    idleMinutes: 30,
  };
  const runtime = {
    activity: jest.fn(async () => ({ busy: [], terminals, at })),
    atRest: jest.fn().mockResolvedValue(resting),
    endTerminal: jest.fn(async (_w, name: string) => {
      terminals = terminals.filter((t) => t.name !== name);
    }),
  };
  const service = new WorkspacesService(
    { findOne: async () => row } as never,
    { findBy: async () => [] } as never,
    { findOne: async () => null } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {
      countUses: async () => ({ total: 0, jobs: 0 }),
      waitingFor: async () => null,
    } as never,
    runtime as never,
    {} as never,
    {} as never,
  );
  return { service, runtime, row };
}

const names = (w: { terminals: { name: string }[] }) =>
  w.terminals.map((t) => t.name);

describe('Closing a terminal', () => {
  it('ends one with nothing but its shell, and leaves the others', async () => {
    const { service } = bench(true);
    const after = await service.closeTerminal(ADA, 'w', 'claude', false);
    expect(names(after)).toEqual(['main']);
  });

  it('says first that something runs, and ends it once told to', async () => {
    const { service, runtime } = bench(false);
    await expect(
      service.closeTerminal(ADA, 'w', 'claude', false),
    ).rejects.toMatchObject({ response: { code: 'WORKSPACE_BUSY' } });
    expect(runtime.endTerminal).not.toHaveBeenCalled();
    expect(
      names(await service.closeTerminal(ADA, 'w', 'claude', true)),
    ).toEqual(['main']);
  });

  it('takes one that is gone already as closed', async () => {
    const { service, runtime } = bench(true);
    await service.closeTerminal(ADA, 'w', 'shell-9', false);
    expect(runtime.endTerminal).not.toHaveBeenCalled();
  });

  it('does not say closed when it is still there', async () => {
    const { service, runtime } = bench(true);
    runtime.endTerminal.mockRejectedValue(new Error('cut'));
    await expect(
      service.closeTerminal(ADA, 'w', 'claude', false),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('is refused while the Workspace is off', async () => {
    const { service, row } = bench(true);
    row.status = 'stopped';
    await expect(
      service.closeTerminal(ADA, 'w', 'claude', true),
    ).rejects.toMatchObject({ response: { code: 'WORKSPACE_IS_OFF' } });
  });
});
