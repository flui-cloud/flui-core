jest.mock('@kubernetes/client-node', () => ({}));

import { AccessRequestService } from './access-request.service';
import { AccessRequestEntity } from '../entities/access-request.entity';

const operator = {
  userId: 'op',
  email: 'op@support.example',
  role: 'user',
  isAdmin: false,
} as never;
const owner = {
  userId: 'own',
  email: 'owner@customer.example',
  role: 'admin',
  isAdmin: true,
} as never;

describe('asking for data and answering', () => {
  const build = () => {
    const rows: AccessRequestEntity[] = [];
    const requests = {
      findOne: jest.fn(
        async ({ where }: any) =>
          rows.find((r) =>
            Object.entries(where).every(([k, v]) => (r as any)[k] === v),
          ) ?? null,
      ),
      find: jest.fn(async () => rows),
      create: (r: any) => ({
        id: `r${rows.length + 1}`,
        createdAt: new Date(),
        ...r,
      }),
      save: jest.fn(async (r: any) => {
        const at = rows.findIndex((x) => x.id === r.id);
        if (at >= 0) rows[at] = r;
        else rows.push(r);
        return r;
      }),
      update: jest.fn(async () => ({ affected: 0 })),
    };
    const applications = {
      findOne: jest.fn(async () => ({
        id: 'a1',
        slug: 'shop-api',
        clusterId: 'c1',
      })),
    };
    const clusters = {
      findOne: jest.fn(async (_q?: unknown) => ({ id: 'c1', name: 'prod' })),
    };
    const projects = { findOne: jest.fn(async () => ({ slug: 'shop' })) };
    const iam = { createGrant: jest.fn(async () => ({ id: 'g1' })) };
    const notices = {
      requested: jest.fn(async () => undefined),
      answered: jest.fn(async () => undefined),
    };
    const service = new AccessRequestService(
      requests as never,
      applications as never,
      clusters as never,
      projects as never,
      iam as never,
      notices as never,
    );
    return { service, rows, iam, notices, applications, clusters };
  };

  const ask = (
    service: AccessRequestService,
    over: Record<string, unknown> = {},
  ) =>
    service.request(
      {
        scope: { kind: 'application', id: 'a1' },
        reason: 'The checkout fails with a database error since this morning.',
        durationMinutes: 120,
        ...over,
      } as never,
      operator,
    );

  it('records what is asked, on exactly one application, and tells the owners', async () => {
    const { service, notices } = build();
    const request = await ask(service);
    expect(request).toMatchObject({
      status: 'pending',
      scopeType: 'selector',
      selector: { slugs: ['shop-api'], clusterId: 'c1' },
      scopeLabel: 'application shop-api',
      requesterEmail: 'op@support.example',
    });
    expect(notices.requested).toHaveBeenCalledWith(request);
  });

  it('wants a reason, a sensible length, and no second request for the same thing', async () => {
    const { service } = build();
    await expect(ask(service, { reason: 'pls' })).rejects.toThrow('Say why');
    await expect(ask(service, { durationMinutes: 10 })).rejects.toThrow(
      'between 15 minutes',
    );
    await expect(ask(service, { durationMinutes: 60 * 24 })).rejects.toThrow(
      '8 hours',
    );
    await ask(service);
    await expect(ask(service)).rejects.toThrow('already asked');
  });

  it('approves with a viewer grant on what was asked, never longer than asked', async () => {
    const { service, iam } = build();
    const request = await ask(service);
    const before = Date.now();
    const decided = await service.approve(request.id, owner, {
      durationMinutes: 600,
    });
    const dto = (iam.createGrant.mock.calls[0] as unknown[])[0] as any;
    expect(dto).toMatchObject({
      principalType: 'user',
      principalRef: 'op@support.example',
      role: 'viewer',
      scopeType: 'selector',
      selector: { slugs: ['shop-api'], clusterId: 'c1' },
    });
    const minutes = (Date.parse(dto.expiresAt) - before) / 60_000;
    expect(Math.round(minutes)).toBe(120);
    expect(decided).toMatchObject({
      status: 'approved',
      grantId: 'g1',
      decidedBy: 'owner@customer.example',
    });
  });

  it('is answered by somebody else, once', async () => {
    const { service } = build();
    const request = await ask(service);
    await expect(service.approve(request.id, operator)).rejects.toThrow(
      'somebody else',
    );
    await service.reject(request.id, owner, 'Use the read replica.');
    await expect(service.approve(request.id, owner)).rejects.toThrow(
      'already rejected',
    );
  });

  it('can be withdrawn by whoever asked, and only by them', async () => {
    const { service } = build();
    const request = await ask(service);
    await expect(service.withdraw(request.id, owner)).rejects.toThrow(
      'Only whoever asked',
    );
    expect((await service.withdraw(request.id, operator)).status).toBe(
      'withdrawn',
    );
  });

  it('reaches a whole cluster or project when that is what is asked', async () => {
    const { service } = build();
    expect(
      await ask(service, { scope: { kind: 'cluster', id: 'c1' } }),
    ).toMatchObject({
      scopeType: 'cluster',
      scopeRef: 'c1',
      scopeLabel: 'cluster prod',
    });
    expect(
      await ask(service, { scope: { kind: 'project', slug: 'shop' } }),
    ).toMatchObject({
      scopeType: 'selector',
      selector: { project: 'shop' },
    });
  });

  it('finds the application by slug and the cluster by name, as listed', async () => {
    const { service, applications, clusters } = build();
    await ask(service, { scope: { kind: 'application', id: 'shop-api' } });
    expect(applications.findOne).toHaveBeenCalledWith({
      where: { slug: 'shop-api' },
    });
    await ask(service, { scope: { kind: 'cluster', id: 'prod' } });
    expect(clusters.findOne.mock.calls[0][0]).toMatchObject({
      where: { name: 'prod' },
    });
  });
});
