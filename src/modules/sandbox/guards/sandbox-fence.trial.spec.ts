import { loadSandboxConfig } from '../sandbox.config';
import { MemoryRepository } from '../testing/memory-repository';
import { ExecutionContext } from '@nestjs/common';
import { SandboxFenceGuard } from './sandbox-fence.guard';
import {
  SANDBOX_TRIAL_ENDED_CODE,
  SANDBOX_TRIAL_SUSPENDED_CODE,
  SandboxTrialLedger,
} from '../trial/sandbox-trial-ledger';

describe('SandboxFenceGuard once a trial has ended', () => {
  const contextFor = (method: string, path: string): ExecutionContext =>
    ({
      getType: () => 'http',
      switchToHttp: () => ({
        getRequest: () => ({
          method,
          path: `/api/v1${path}`,
          route: { path: `/api/v1${path}` },
          params: {},
          user: {
            userId: 'u1',
            email: 'u1@example.com',
            isAdmin: false,
            role: 'user',
          },
        }),
      }),
    }) as unknown as ExecutionContext;

  const build = (
    state: string | null,
    visitor = false,
    over: Record<string, unknown> = {},
  ) => {
    const ledger = new SandboxTrialLedger(
      new MemoryRepository(
        state ? [{ userId: 'u1', state, endsAt: new Date(), ...over }] : [],
      ) as never,
      loadSandboxConfig({ SANDBOX_ENABLED: 'true' }),
    );
    return new SandboxFenceGuard(
      {
        resolveAccess: async () => ({ isSandbox: true, isVisitor: visitor }),
      } as never,
      { touch: async () => undefined } as never,
      {
        get: (token: unknown) => {
          if (token === SandboxTrialLedger) return ledger;
          throw new Error('not here');
        },
      } as never,
    );
  };

  it('refuses a change to the guest’s own application', async () => {
    await expect(
      build('ended').canActivate(contextFor('PATCH', '/applications/:id')),
    ).rejects.toMatchObject({ response: { code: SANDBOX_TRIAL_ENDED_CODE } });
  });

  it('refuses a suspended guest the same way, while their trial still runs', async () => {
    const guard = build('active', false, { suspendedAt: new Date() });
    await expect(
      guard.canActivate(contextFor('PATCH', '/applications/:id')),
    ).rejects.toMatchObject({
      response: { code: SANDBOX_TRIAL_SUSPENDED_CODE },
    });
    await expect(
      guard.canActivate(contextFor('GET', '/applications/:id')),
    ).resolves.toBe(true);
  });

  it('still lets the guest read, delete, and talk to their agent', async () => {
    const guard = build('ended');
    await expect(
      guard.canActivate(contextFor('GET', '/applications/:id')),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(contextFor('DELETE', '/applications/:id')),
    ).resolves.toBe(true);
    await expect(guard.canActivate(contextFor('POST', '/mcp'))).resolves.toBe(
      true,
    );
  });

  it('changes nothing while the trial runs, or for a guest without one', async () => {
    await expect(
      build('active').canActivate(contextFor('PATCH', '/applications/:id')),
    ).resolves.toBe(true);
    await expect(
      build(null).canActivate(contextFor('PATCH', '/applications/:id')),
    ).resolves.toBe(true);
  });
});
