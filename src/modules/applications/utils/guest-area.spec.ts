import { guestAreaRefusal } from './guest-area';
import { SandboxTenantState } from '../../sandbox/entities/sandbox-tenant.entity';

describe('where a guest application may be deployed', () => {
  const rows = [
    {
      userId: 'g1',
      state: SandboxTenantState.EXPIRED,
      namespace: 'p-area-old',
    },
    {
      userId: 'g1',
      state: SandboxTenantState.CLAIMED,
      namespace: 'p-area-now',
    },
  ];
  const tenants = {
    findOne: jest.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        rows.find((r) =>
          Object.entries(where).every(
            ([k, v]) => (r as Record<string, unknown>)[k] === v,
          ),
        ) ?? null,
    ),
  };

  it('deploys into the area the guest holds now, whatever expired before it', async () => {
    await expect(
      guestAreaRefusal(
        { userId: 'g1', k8sNamespace: 'p-area-now' },
        tenants as never,
      ),
    ).resolves.toBeNull();
  });

  it('refuses any other space, the guest’s expired area included', async () => {
    await expect(
      guestAreaRefusal(
        { userId: 'g1', k8sNamespace: 'p-area-old' },
        tenants as never,
      ),
    ).resolves.toMatch(/only in its own area/);
    await expect(
      guestAreaRefusal(
        { userId: 'g1', k8sNamespace: 'kube-system' },
        tenants as never,
      ),
    ).resolves.toMatch(/only in its own area/);
  });

  it('leaves alone an application of someone who holds no area', async () => {
    await expect(
      guestAreaRefusal(
        { userId: 'admin', k8sNamespace: 'anything' },
        tenants as never,
      ),
    ).resolves.toBeNull();
    await expect(
      guestAreaRefusal(
        { userId: null, k8sNamespace: 'flui-system' },
        tenants as never,
      ),
    ).resolves.toBeNull();
  });
});
