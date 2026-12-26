jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { Request } from 'express';
import { NotFoundException } from '@nestjs/common';
import { SandboxClaimController } from './sandbox-claim.controller';
import { loginUrl } from './sandbox-entry';
import { loadSandboxConfig } from './sandbox.config';
import { SandboxTenantEntity } from './entities/sandbox-tenant.entity';
import { SANDBOX_GUEST_REQUEST } from './guards/sandbox-fence.guard';

describe('the login URL a guest is handed', () => {
  it('assumes https for a bare hostname, which is what production passes', () => {
    expect(loginUrl('try.flui.cloud')).toBe('https://try.flui.cloud');
    expect(loginUrl('app.tidy-marmot.109-123-252-6.nip.io')).toBe(
      'https://app.tidy-marmot.109-123-252-6.nip.io',
    );
  });

  it('leaves a value that already carries a scheme alone', () => {
    expect(loginUrl('http://localhost:4200')).toBe('http://localhost:4200');
    expect(loginUrl('https://try.flui.cloud')).toBe('https://try.flui.cloud');
  });
});

describe('the area a guest holds', () => {
  const touched = jest.fn(async () => undefined);
  const build = (held: Partial<SandboxTenantEntity> | null) =>
    new SandboxClaimController(
      { findActiveForUser: async () => held } as never,
      { origin: 'https://demo.flui.cloud' } as never,
      loadSandboxConfig({ SANDBOX_TTL_HOURS: '72' }),
      { touch: touched } as never,
    );
  const req = (userId?: string, guest = true) =>
    ({
      user: userId ? { userId } : undefined,
      ...(guest ? { [SANDBOX_GUEST_REQUEST]: { level: 'full' } } : {}),
    }) as unknown as Request;

  it('says how long is left of it', async () => {
    const expiresAt = new Date(Date.now() + 3_600_000);
    const session = await build({ expiresAt }).session(req('u1'));

    expect(session.hasArea).toBe(true);
    expect(session.expiresAt).toBe(expiresAt.toISOString());
    expect(session.secondsRemaining).toBeGreaterThan(3500);
    expect(session.ttlHours).toBe(72);
    expect(session.loginUrl).toBe('https://demo.flui.cloud');
  });

  it('tells a guest who has only looked around that they hold no area yet', async () => {
    const session = await build(null).session(req('u1'));

    expect(session.hasArea).toBe(false);
    expect(session.expiresAt).toBeNull();
    expect(session.secondsRemaining).toBe(0);
  });

  it('says whether the guest is a visitor who has not signed in', async () => {
    const visitorReq = {
      user: { userId: 'v1' },
      [SANDBOX_GUEST_REQUEST]: { userId: 'v1', visitor: true },
    } as unknown as Request;

    expect((await build(null).session(visitorReq)).visitor).toBe(true);
    expect((await build(null).session(req('u1'))).visitor).toBe(false);
  });

  it('names the catalog entries the trial does not install', async () => {
    const session = await build(null).session(req('u1'));
    expect(session.catalogExcluded).toEqual(
      expect.arrayContaining([
        'harbor',
        'vaultwarden',
        'nextcloud',
        'gitea',
        'activepieces',
      ]),
    );
  });

  it('answers nothing, not an error, to anyone who is not a demo guest', async () => {
    await expect(
      build({ expiresAt: new Date() }).session(req('u1', false)),
    ).resolves.toBeNull();
  });

  it('never exposes the namespace of the area', async () => {
    const session = await build({
      expiresAt: new Date(),
      namespace: 'p-area-1234',
    }).session(req('u1'));

    expect(JSON.stringify(session)).not.toContain('p-area-1234');
  });
});

describe("keeping a guest's applications", () => {
  it('counts as an action of the guest and answers with the area', async () => {
    const touch = jest.fn(async () => undefined);
    const controller = new SandboxClaimController(
      {
        findActiveForUser: async () => ({
          expiresAt: new Date(Date.now() + 1000),
        }),
      } as never,
      { origin: 'https://demo.flui.cloud' } as never,
      loadSandboxConfig({}),
      { touch } as never,
    );
    const req = {
      user: { userId: 'u1' },
      [SANDBOX_GUEST_REQUEST]: { userId: 'u1' },
    } as unknown as Request;

    const session = await controller.keep(req);

    expect(touch).toHaveBeenCalledWith('u1');
    expect(session.hasArea).toBe(true);
  });

  it('still refuses somebody who is not a demo guest', async () => {
    const controller = new SandboxClaimController(
      { findActiveForUser: async () => null } as never,
      { origin: 'https://demo.flui.cloud' } as never,
      loadSandboxConfig({}),
      { touch: async () => undefined } as never,
    );
    const req = { user: { userId: 'u1' } } as unknown as Request;

    await expect(controller.keep(req)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('how long a guest’s applications stay', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { appsKeptUntil } = require('./sandbox-claim.controller');
  const day = 24 * 3_600_000;

  it('counts from the guest’s last action, so pressing Keep moves it', () => {
    const last = new Date('2026-10-11T08:00:00.000Z');
    expect(
      appsKeptUntil({ lastActiveAt: last, claimedAt: new Date(0) }, day),
    ).toBe('2026-10-12T08:00:00.000Z');
  });

  it('falls back to when the area was taken, and says nothing without an area', () => {
    const claimed = new Date('2026-10-11T00:00:00.000Z');
    expect(appsKeptUntil({ lastActiveAt: null, claimedAt: claimed }, day)).toBe(
      '2026-10-12T00:00:00.000Z',
    );
    expect(appsKeptUntil(null, day)).toBeNull();
  });
});
