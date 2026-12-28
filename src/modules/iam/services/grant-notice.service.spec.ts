jest.mock('@kubernetes/client-node', () => ({}));

import { GrantNoticeService, sentenceFor } from './grant-notice.service';
import { InboxBellService } from '../../inbox/inbox-bell.service';
import { MailSendService } from '../../mail/services/mail-send.service';
import { IamRoleBindingEntity } from '../entities/iam-role-binding.entity';

const NOW = new Date('2026-09-28T10:00:00Z');
const HOUR = 3_600_000;

function grant(over: Partial<IamRoleBindingEntity>): IamRoleBindingEntity {
  return {
    id: 'g1',
    principalType: 'user',
    principalRef: 'op@support.example',
    role: 'platform_operator',
    scopeType: 'global',
    scopeRef: null,
    selector: null,
    createdAt: new Date(NOW.getTime() - 6 * 24 * HOUR),
    expiresAt: new Date(NOW.getTime() + 12 * HOUR),
    grantedBy: 'owner@customer.example',
    expiringNoticeAt: null,
    expiredNoticeAt: null,
    ...over,
  } as IamRoleBindingEntity;
}

function harness(rows: IamRoleBindingEntity[]) {
  const updates: Array<[Record<string, unknown>, Record<string, unknown>]> = [];
  const bindings = {
    find: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const upTo = (where.expiresAt as { value: Date }).value;
      return rows.filter(
        (r) =>
          !!r.expiresAt &&
          r.expiresAt <= upTo &&
          ('expiringNoticeAt' in where
            ? !r.expiringNoticeAt
            : !r.expiredNoticeAt),
      );
    }),
    update: jest.fn(
      async (
        where: Record<string, unknown>,
        patch: Record<string, unknown>,
      ) => {
        updates.push([where, patch]);
        const row = rows.find(
          (r) =>
            r.id === where.id &&
            Object.keys(where).every(
              (k) => k === 'id' || !r[k as keyof IamRoleBindingEntity],
            ),
        );
        if (!row) return { affected: 0 };
        Object.assign(row, patch);
        return { affected: 1 };
      },
    ),
  };
  const users = {
    find: async () => [{ id: 'admin-1', email: 'admin@customer.example' }],
    findOne: async () => ({ id: 'owner-1', email: 'owner@customer.example' }),
  };
  const ring = jest.fn();
  const send = jest.fn().mockResolvedValue({});
  const moduleRef = {
    get: (token: unknown) =>
      token === InboxBellService
        ? { ring }
        : token === MailSendService
          ? { send }
          : undefined,
  };
  const config = {
    get: (k: string) =>
      ({
        MAIL_FROM: 'flui@customer.example',
        FRONTEND_URL: 'https://app.customer.example',
      })[k],
  };
  const svc = new GrantNoticeService(
    bindings as never,
    users as never,
    config as never,
    moduleRef as never,
  );
  return { svc, ring, send, updates, bindings };
}

describe('GrantNoticeService', () => {
  it('warns the day before a grant lent for longer than a day ends, the person holding it included, once', async () => {
    const row = grant({});
    const { svc, send, ring } = harness([row]);
    await svc.sweep(NOW);
    await svc.sweep(NOW);
    expect(send).toHaveBeenCalledTimes(1);
    const recipients = send.mock.calls[0][0].to.map(
      (t: { email: string }) => t.email,
    );
    expect(recipients).toEqual(
      expect.arrayContaining([
        'admin@customer.example',
        'owner@customer.example',
        'op@support.example',
      ]),
    );
    expect(ring).toHaveBeenCalledTimes(1);
    expect(ring.mock.calls[0][0]).toEqual(['admin-1', 'owner-1']);
  });

  it('does not warn ahead of a grant lent for less than a day: the grant notice already said when', async () => {
    const row = grant({
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
      expiresAt: new Date(NOW.getTime() + 6 * HOUR),
    });
    const { svc, send, updates } = harness([row]);
    await svc.sweep(NOW);
    expect(send).not.toHaveBeenCalled();
    expect(updates[0][1]).toHaveProperty('expiringNoticeAt');
  });

  it('announces the end once, to the administrators and the lender', async () => {
    const row = grant({
      expiresAt: new Date(NOW.getTime() - HOUR),
      expiringNoticeAt: new Date(NOW.getTime() - 20 * HOUR),
    });
    const { svc, send } = harness([row]);
    await svc.sweep(NOW);
    await svc.sweep(NOW);
    expect(send).toHaveBeenCalledTimes(1);
    const recipients = send.mock.calls[0][0].to.map(
      (t: { email: string }) => t.email,
    );
    expect(recipients).not.toContain('op@support.example');
    expect(send.mock.calls[0][0].subject).toContain('has ended');
  });

  it('stays quiet when another copy of the API claimed the notice first', async () => {
    const row = grant({});
    const { svc, send, bindings } = harness([row]);
    bindings.update.mockResolvedValueOnce({ affected: 0 });
    await svc.sweep(NOW);
    expect(send).not.toHaveBeenCalled();
    expect(bindings.update.mock.calls[0][0]).toMatchObject({ id: 'g1' });
    expect(bindings.update.mock.calls[0][0]).toHaveProperty('expiringNoticeAt');
  });

  it('announces the end only when its own claim marked it', async () => {
    const row = grant({
      expiresAt: new Date(NOW.getTime() - HOUR),
      expiringNoticeAt: new Date(NOW.getTime() - 20 * HOUR),
    });
    const { svc, send, bindings } = harness([row]);
    bindings.update.mockResolvedValueOnce({ affected: 0 });
    await svc.sweep(NOW);
    expect(send).not.toHaveBeenCalled();
  });

  it('announces a temporary grant when it is made, and nothing for a standing one', async () => {
    const { svc, send } = harness([]);
    await svc.granted(grant({ expiresAt: null }));
    expect(send).not.toHaveBeenCalled();
    await svc.granted(grant({}));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('asks for an answer with a link to the request, in the same card as the alerts', async () => {
    const { svc, send, ring } = harness([]);
    await svc.requested({
      id: 'r1',
      requesterEmail: 'op@support.example',
      scopeLabel: 'application shop-api',
      reason: 'Checkout fails since this morning',
      durationMinutes: 45,
      createdAt: new Date('2026-12-02T13:16:00Z'),
    } as never);
    const message = send.mock.calls[0][0];
    expect(message.subject).toBe(
      '[customer.example] Access request: op@support.example asks for application shop-api',
    );
    expect(message.html).toContain(
      'href="https://app.customer.example/management/access/temporary?request=r1"',
    );
    expect(message.reference).toBe('access-request:r1');
    expect(ring.mock.calls[0][1].summary).toContain('for 45 min');
  });

  it('says who, what and until when', () => {
    expect(
      sentenceFor(
        'granted',
        'Platform operator',
        'op@x',
        '2026-10-01T00:00:00.000Z',
      ),
    ).toBe(
      'op@x was given Platform operator access until 2026-10-01T00:00:00.000Z.',
    );
  });
});

describe('an access request on the bell', () => {
  const request = {
    id: 'r1',
    requesterEmail: 'op@support.example',
    scopeLabel: 'application shop-api',
    reason: 'Checkout fails',
    durationMinutes: 45,
    createdAt: new Date('2026-12-02T13:16:00Z'),
  };

  it('waits for an answer, and one answer closes it for everyone it was put to', async () => {
    const { svc, ring } = harness([]);
    await svc.requested(request as never);
    await svc.answered({ ...request, status: 'approved' } as never);
    const [asked, closed, told] = ring.mock.calls;
    expect(asked[1]).toMatchObject({ kind: 'fired', needs: [] });
    expect(asked[1].waitsUntil.getTime()).toBeGreaterThan(
      request.createdAt.getTime(),
    );
    expect(closed[0]).toEqual(['admin-1']);
    expect(closed[1]).toMatchObject({
      id: asked[1].id,
      kind: 'resolved',
      startsAt: asked[1].startsAt,
    });
    expect(told[1]).toMatchObject({ title: 'Access approved', notice: true });
  });
});
