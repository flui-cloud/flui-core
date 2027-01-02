jest.mock('@kubernetes/client-node', () => ({}));

import { ModelAccessService } from './model-access.service';

const SERVER = { slug: 'gw', k8sNamespace: 'p-ai', port: 4000 };
const ADDRESS = 'http://gw-svc.p-ai.svc.cluster.local:4000/v1';

function world(over: { app?: object; look?: object; taken?: object[] } = {}) {
  const app: any = {
    id: 'app-1',
    name: 'Shop',
    clusterId: 'c1',
    env: [],
    ...over.app,
  };
  const rows: any[] = [];
  const secrets: string[] = [];
  const others: any[] = [];
  const accesses = {
    find: async () => [
      ...others,
      ...rows.map((r) => ({ ...r, application: app })),
    ],
    findOne: async () => rows[0] ?? null,
    upsert: async (row: any) => {
      rows[0] = { id: 'row-1', ...rows[0], ...row };
    },
    update: async (_: unknown, change: object) =>
      void Object.assign(rows[0], change),
    delete: async () => void rows.splice(0),
  };
  const variables = {
    upsertAppConfig: jest.fn(
      async (_: string, data: Record<string, string>, gone: string[] = []) => {
        app.env = app.env.filter(
          (e: any) => !gone.includes(e.name) && !(e.name in data),
        );
        app.env.push(
          ...Object.entries(data).map(([name, value]) => ({ name, value })),
        );
      },
    ),
    upsertAppSecret: jest.fn(
      async (_: string, data: Record<string, string>, gone: string[] = []) => {
        secrets.push(...Object.values(data));
        app.env = app.env.filter(
          (e: any) => !gone.includes(e.name) && !(e.name in data),
        );
        app.env.push(
          ...Object.entries(data).map(([name, value]) => ({
            name,
            value: `enc:${value}`,
            secret: true,
          })),
        );
      },
    ),
  };
  const origins = [
    { prefix: 'mistral', address: 'https://m.example/v1', secret: 'pk' },
  ];
  const sources = {
    of: jest.fn(async () => origins),
    offered: async () => [{ models: ['mistral/large', 'mistral/small'] }],
  };
  let look: object = over.look ?? { state: 'running', server: SERVER };
  const gateways = {
    ensure: jest.fn(),
    of: async () => ({ id: 'g1', clusterId: 'c1', catalogInstallId: 'i-gw' }),
    all: async () => [{ clusterId: 'c1' }],
    look: async () => look,
    apply: jest.fn(),
    addressOf: () => ADDRESS,
    privateAddressesOf: jest.fn(async () => ['10.43.0.9']),
    ask: jest.fn(),
  };
  const runner = {
    connect: async () => undefined,
    query: async () => [{ held: true }],
    release: async () => undefined,
  };
  const service = new ModelAccessService(
    accesses as never,
    { findById: async () => app } as never,
    variables as never,
    {
      encrypt: (v: string) => `enc:${v}`,
      decrypt: (v: string) => v.replace(/^enc:/, ''),
    } as never,
    sources as never,
    gateways as never,
    { createQueryRunner: () => runner } as never,
  );
  const value = (name: string) =>
    app.env.find((e: any) => e.name === name)?.value;
  return {
    service,
    app,
    rows,
    others,
    variables,
    gateways,
    origins,
    secrets,
    value,
    nowLook: (next: object) => (look = next),
  };
}

describe('what an application used this month', () => {
  const given = async () => {
    const w = world();
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    return w;
  };

  it('is what the gateway counted for it', async () => {
    const w = await given();
    const month = { tokens: 1500, until: '2027-02-01T00:00:00Z' };
    w.gateways.ask.mockResolvedValue(
      new Map([
        ['flui-row-1', month],
        ['flui-other', { tokens: 9, until: null }],
      ]),
    );
    expect((await w.service.withMonth('app-1'))?.month).toEqual(month);
  });

  it('is not known when the gateway does not answer, and the rest still is', async () => {
    const w = await given();
    w.gateways.ask.mockRejectedValue(new Error('no answer'));
    const found = await w.service.withMonth('app-1');
    expect(found?.access.models).toEqual(['mistral/large']);
    expect(found?.month).toBeUndefined();
  });

  it('asks nothing of a gateway that is still starting', async () => {
    const w = await given();
    w.nowLook({ state: 'starting' });
    expect((await w.service.withMonth('app-1'))?.month).toBeUndefined();
    expect(w.gateways.ask).not.toHaveBeenCalled();
  });
});

describe('giving an application its models', () => {
  it('writes an address, a key of its own and the first model', async () => {
    const w = world();
    const access = await w.service.give(
      'app-1',
      { models: ['mistral/small', 'mistral/large'] },
      {},
    );
    expect(access.state).toBe('ready');
    expect(w.value('OPENAI_BASE_URL')).toBe(ADDRESS);
    expect(w.value('OPENAI_MODEL')).toBe('mistral/small');
    expect(w.value('OPENAI_API_KEY')).toMatch(/^enc:sk-flui-[0-9a-f]{64}$/);
    expect(w.rows[0].encryptedKey).toBe(w.value('OPENAI_API_KEY'));
  });

  it('gives none to the gateway itself', async () => {
    const w = world({ app: { metadata: { catalogInstallId: 'i-gw' } } });
    await expect(
      w.service.give('app-1', { models: ['mistral/large'] }, {}),
    ).rejects.toThrow('This is the model gateway');
    expect(w.rows).toHaveLength(0);
  });

  it('waits for the gateway, then writes them', async () => {
    const w = world({ look: { state: 'starting' } });
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    expect(w.rows[0].state).toBe('waiting');
    expect(w.app.env).toEqual([]);
    w.nowLook({ state: 'running', server: SERVER });
    await w.service.round();
    expect(w.rows[0].state).toBe('ready');
    expect(w.value('OPENAI_BASE_URL')).toBe(ADDRESS);
  });

  it('writes nothing again when nothing changed', async () => {
    const w = world();
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    await w.service.round();
    expect(w.variables.upsertAppConfig).toHaveBeenCalledTimes(1);
    expect(w.variables.upsertAppSecret).toHaveBeenCalledTimes(1);
  });

  it('refuses a model nobody offers, and installs nothing for it', async () => {
    const w = world();
    await expect(
      w.service.give('app-1', { models: ['mistral/other'] }, {}),
    ).rejects.toThrow('mistral/other');
    expect(w.gateways.ensure).not.toHaveBeenCalled();
  });

  it('does not write over a variable somebody set', async () => {
    const w = world({
      app: {
        env: [{ name: 'OPENAI_API_KEY', value: 'enc:mine', secret: true }],
      },
    });
    await expect(
      w.service.give('app-1', { models: ['mistral/large'] }, {}),
    ).rejects.toThrow('already has OPENAI_API_KEY');
    await w.service.give(
      'app-1',
      { models: ['mistral/large'], variables: { key: 'MODEL_KEY' } },
      {},
    );
    expect(w.value('OPENAI_API_KEY')).toBe('enc:mine');
    expect(w.value('MODEL_KEY')).toMatch(/^enc:sk-flui-/);
  });

  it('keeps the key when the models change, and moves the variables', async () => {
    const w = world();
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    const key = w.value('OPENAI_API_KEY');
    await w.service.give(
      'app-1',
      { models: ['mistral/small'], variables: { address: 'LLM_URL' } },
      {},
    );
    expect(w.value('OPENAI_API_KEY')).toBe(key);
    expect(w.value('OPENAI_MODEL')).toBe('mistral/small');
    expect(w.value('LLM_URL')).toBe(ADDRESS);
    expect(w.value('OPENAI_BASE_URL')).toBeUndefined();
  });

  it('keeps the limits nobody mentioned, and removes them only when told', async () => {
    const w = world();
    const models = ['mistral/large'];
    await w.service.give(
      'app-1',
      { models, tokensPerMonth: 5000, requestsPerMinute: 4 },
      {},
    );
    await w.service.give('app-1', { models, requestsPerMinute: 9 }, {});
    expect(w.rows[0]).toMatchObject({
      tokensPerMonth: 5000,
      requestsPerMinute: 9,
    });
    await w.service.give('app-1', { models, tokensPerMonth: null }, {});
    expect(w.rows[0]).toMatchObject({
      tokensPerMonth: null,
      requestsPerMinute: 9,
    });
  });

  it('puts a new key where the old one was', async () => {
    const w = world();
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    await w.service.renewKey('app-1');
    expect(new Set(w.secrets).size).toBe(2);
    expect(w.value('OPENAI_API_KEY')).toBe(w.rows[0].encryptedKey);
    expect(await w.service.shown(w.rows[0])).toEqual({
      address: ADDRESS,
      key: w.secrets[1],
    });
  });

  it('takes back only what it wrote', async () => {
    const w = world({ app: { env: [{ name: 'PORT', value: '80' }] } });
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    await w.service.take('app-1');
    expect(w.app.env).toEqual([{ name: 'PORT', value: '80' }]);
    expect(w.gateways.apply.mock.lastCall[2]).toEqual({ models: [], keys: [] });
  });

  it('says which model is gone with its provider', async () => {
    const w = world();
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    w.origins.splice(0);
    await w.service.round();
    expect(w.rows[0]).toMatchObject({
      state: 'failed',
      reason: 'Nothing answers for mistral/large any more.',
    });
  });

  it('closes the key of an application that was deleted', async () => {
    const w = world();
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    w.app.deletedAt = new Date();
    await w.service.round();
    expect(w.gateways.apply.mock.lastCall[2].keys).toEqual([]);
    expect(w.rows).toEqual([]);
  });

  it('keeps waiting when the gateway does not answer', async () => {
    const w = world();
    w.gateways.apply.mockRejectedValueOnce(new Error('no answer'));
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    expect(w.rows[0]).toMatchObject({
      state: 'waiting',
      reason: expect.stringContaining('tries again'),
    });
    await w.service.round();
    expect(w.rows[0]).toMatchObject({ state: 'ready', reason: null });
  });

  it('writes the variables again until the cluster has taken them', async () => {
    const w = world();
    w.variables.upsertAppSecret.mockImplementationOnce(
      async (_: string, data: Record<string, string>) => {
        w.app.env.push({
          name: 'OPENAI_API_KEY',
          value: `enc:${data.OPENAI_API_KEY}`,
          secret: true,
        });
        throw new Error('no cluster');
      },
    );
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    expect(w.rows[0]).toMatchObject({
      state: 'waiting',
      reason: expect.stringContaining('did not take the variables'),
    });
    await w.service.round();
    expect(w.variables.upsertAppSecret).toHaveBeenCalledTimes(2);
    expect(w.rows[0]).toMatchObject({ state: 'ready', reason: null });
  });

  it('serves the applications after one it could not serve', async () => {
    const w = world();
    w.others.push(
      { id: 'lost', encryptedKey: null, models: ['mistral/large'] },
      {
        id: 'broken',
        encryptedKey: 'enc:k',
        models: ['mistral/large'],
        variables: null,
      },
    );
    for (const other of w.others) other.application = { id: 'x', env: [] };
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    expect(w.value('OPENAI_BASE_URL')).toBe(ADDRESS);
    expect(w.gateways.apply.mock.lastCall[2].keys).toHaveLength(2);
  });

  it('can be asked again to take the models away when the cluster did not answer', async () => {
    const w = world();
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    w.variables.upsertAppSecret.mockRejectedValueOnce(new Error('no cluster'));
    await expect(w.service.take('app-1')).rejects.toThrow('no cluster');
    expect(w.rows).toHaveLength(1);
    await w.service.take('app-1');
    expect(w.rows).toHaveLength(0);
    expect(w.app.env).toEqual([]);
  });

  it('does one change at a time on a cluster', async () => {
    const w = world();
    let inside = 0;
    let most = 0;
    w.gateways.ensure.mockImplementation(async () => {
      most = Math.max(most, ++inside);
      await new Promise((done) => setTimeout(done, 5));
      inside--;
    });
    const models = ['mistral/large'];
    await Promise.all([
      w.service.give('app-1', { models }, {}),
      w.service.give('app-1', { models }, {}),
    ]);
    expect(most).toBe(1);
  });

  it('tells a catalog application where it looks for a model, and takes all of it back', async () => {
    const labels = {
      'flui.cloud/catalog-app': 'metabase',
      'flui.cloud/composed-component': 'metabase',
    };
    const w = world({ app: { labels } });
    await w.service.give('app-1', { models: ['mistral/large'] }, {});
    expect(w.value('MB_LLM_VLLM_API_BASE_URL')).toBe(ADDRESS);
    expect(w.value('MB_LLM_METABOT_PROVIDER')).toBe('vllm/mistral/large');
    expect(w.value('MB_LLM_ALLOWED_NETWORKS')).toBe('allow-private');
    expect(w.value('MB_LLM_VLLM_API_KEY')).toMatch(/^enc:sk-flui-/);
    expect(w.value('OPENAI_BASE_URL')).toBeUndefined();
    await w.service.take('app-1');
    expect(w.app.env).toEqual([]);
  });

  describe('of an application that refuses private addresses', () => {
    const FLOWS = {
      labels: {
        'flui.cloud/catalog-app': 'activepieces',
        'flui.cloud/composed-component': 'app',
      },
    };
    const LIST = 'AP_SSRF_ALLOW_LIST';
    const mine = (value: string) => ({
      app: { ...FLOWS, env: [{ name: LIST, value }] },
    });

    it('opens the way to the gateway alone, and closes it again', async () => {
      const w = world({ app: FLOWS });
      const given = await w.service.give(
        'app-1',
        { models: ['mistral/large'] },
        {},
      );
      expect(given.state).toBe('ready');
      expect(w.value(LIST)).toBe('10.43.0.9');
      await w.service.take('app-1');
      expect(w.app.env).toEqual([]);
    });

    it('shows the key as it is pasted there', async () => {
      const w = world({ app: FLOWS });
      const given = await w.service.give(
        'app-1',
        { models: ['mistral/large'] },
        {},
      );
      const shown = await w.service.shown(given);
      expect(shown.key).toMatch(/^Bearer sk-flui-[0-9a-f]{64}$/);
      expect(w.value('OPENAI_API_KEY')).toMatch(/^enc:sk-flui-/);
    });

    it('keeps the addresses a person added', async () => {
      const w = world(mine('10.0.0.1, 10.0.0.2'));
      await w.service.give('app-1', { models: ['mistral/large'] }, {});
      expect(w.value(LIST)).toBe('10.0.0.1,10.0.0.2,10.43.0.9');
      await w.service.give('app-1', { models: ['mistral/small'] }, {});
      expect(w.value(LIST)).toBe('10.0.0.1,10.0.0.2,10.43.0.9');
      await w.service.take('app-1');
      expect(w.value(LIST)).toBe('10.0.0.1,10.0.0.2');
    });

    it('follows a gateway that moved, and forgets where it was', async () => {
      const w = world({ app: FLOWS });
      await w.service.give('app-1', { models: ['mistral/large'] }, {});
      w.gateways.privateAddressesOf.mockResolvedValue(['10.43.0.10']);
      await w.service.round();
      expect(w.value(LIST)).toBe('10.43.0.10');
    });
  });
});
