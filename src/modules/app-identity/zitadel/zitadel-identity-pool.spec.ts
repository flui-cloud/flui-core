jest.mock('./zitadel-system-token', () => ({
  zitadelSystemToken: () => 'system-jwt',
}));

import { ZitadelIdentityPool } from './zitadel-identity-pool';

function build(answers: Record<string, unknown> = {}) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const fetchFn = jest.fn(async (url: string, init: RequestInit) => {
    const path = url.replace('https://id.example.com', '');
    calls.push({
      method: init.method ?? 'GET',
      path,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const answer = answers[path] ?? {};
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify(answer),
    } as Response;
  });
  const pool = new ZitadelIdentityPool(
    'https://id.example.com',
    'pem',
    fetchFn as never,
  );
  return { pool, calls };
}

describe('the identity pool of a Zitadel install', () => {
  it('keeps its email provider through the admin API of its own instance', async () => {
    const { pool, calls } = build({
      '/admin/v1/email/_search': {
        result: [
          {
            id: 'e1',
            description: 'Flui mail',
            state: 'EMAIL_PROVIDER_ACTIVE',
            http: { endpoint: 'https://flui.example.com/x' },
          },
        ],
      },
      '/admin/v1/email/http': { id: 'e2', signingKey: 'sk' },
      '/admin/v1/email/http/e1': { signingKey: 'rotated' },
    });
    await expect(pool.listEmailProviders()).resolves.toEqual([
      {
        id: 'e1',
        description: 'Flui mail',
        state: 'EMAIL_PROVIDER_ACTIVE',
        http: { endpoint: 'https://flui.example.com/x', signingKey: null },
      },
    ]);
    await expect(
      pool.addHttpEmailProvider('https://flui.example.com/y', 'Flui mail'),
    ).resolves.toEqual({ id: 'e2', signingKey: 'sk' });
    await expect(
      pool.updateHttpEmailProvider(
        'e1',
        'https://flui.example.com/y',
        'Flui mail',
        true,
      ),
    ).resolves.toEqual({ signingKey: 'rotated' });
    await pool.activateEmailProvider('e1');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /admin/v1/email/_search',
      'POST /admin/v1/email/http',
      'PUT /admin/v1/email/http/e1',
      'POST /admin/v1/email/e1/_activate',
    ]);
    expect(calls[2].body).toEqual({
      endpoint: 'https://flui.example.com/y',
      description: 'Flui mail',
      expirationSigningKey: '0s',
    });
  });

  it('resends a pending invitation without ever asking for the code back', async () => {
    const { pool, calls } = build();
    await pool.resendInvite('u 1');
    expect(calls).toEqual([
      { method: 'POST', path: '/v2/users/u%201/invite_code/resend', body: {} },
    ]);
  });

  it('reports a person who has not accepted the invitation yet as invited', async () => {
    const { pool } = build({
      '/admin/v1/orgs/_search': { result: [{ id: 'org1' }] },
      '/v2/users': {
        result: [
          {
            userId: 'pending',
            username: 'a@example.com',
            state: 'USER_STATE_ACTIVE',
            human: { email: { email: 'a@example.com' } },
          },
          {
            userId: 'accepted',
            username: 'b@example.com',
            state: 'USER_STATE_ACTIVE',
            human: {
              email: { email: 'b@example.com', isVerified: true },
              passwordChanged: '2026-11-29T21:00:00Z',
            },
          },
          {
            userId: 'blocked',
            username: 'c@example.com',
            state: 'USER_STATE_INACTIVE',
            human: { email: { email: 'c@example.com' } },
          },
        ],
      },
    });
    const users = await pool.listUsers();
    expect(users.map((u) => [u.id, u.state])).toEqual([
      ['pending', 'invited'],
      ['accepted', 'active'],
      ['blocked', 'blocked'],
    ]);
  });
});
