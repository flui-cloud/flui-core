jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { z } from 'zod';
import { ALWAYS_ASK_ACTIONS } from '../../action-cycle/action-cycle.core';
import { ACTION_CYCLE_KEY } from '../../action-cycle/action-cycle.decorator';
import { StackClonesController } from '../../stacks/controllers/stack-clones.controller';
import { StackInstanceController } from '../../stacks/controllers/stack-instance.controller';
import { StackInstanceSettingsController } from '../../stacks/controllers/stack-instance-settings.controller';
import { StackInstanceDefaultsController } from '../../stacks/controllers/stack-instance-defaults.controller';
import { StackInstancesController } from '../../stacks/controllers/stack-instances.controller';
import { MCP_SCOPE, SCOPE_TIER } from '../constants/mcp-scopes';
import { isOfferedToGuest } from '../services/sandbox-tool-visibility';
import { McpToolContext, runTool, toolInputSchema } from './mcp-tool.util';
import { STACK_COPY_TOOLS } from './stack-copy.tools';

const P = '3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const Q = '5b1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const S = '7a1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const I = '9b1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const AT = '2027-01-02T10:00:00Z';
const STACK = `/projects/${P}/stacks/${S}`;
const INSTANCE = `/projects/${P}/stack-instances/${I}`;

const tool = (name: string) => STACK_COPY_TOOLS.find((t) => t.name === name)!;

async function call(
  name: string,
  args: Record<string, unknown>,
  answer: unknown = { id: I },
) {
  const sent: unknown[][] = [];
  const send =
    (method: string) =>
    async (...rest: unknown[]) => {
      sent.push([method, ...rest.filter((r) => r !== undefined)]);
      return answer;
    };
  const ctx = {
    user: { userId: 'u1', email: 'agent@example.test' },
    scopes: new Set<string>(STACK_COPY_TOOLS.map((t) => t.scope)),
    allowDestructive: true,
    surface: 'mcp',
    actor: { kind: 'agent', keyId: 'k1' },
    audit: { record: jest.fn().mockResolvedValue(undefined) },
    api: {
      get: send('GET'),
      post: send('POST'),
      put: send('PUT'),
      patch: send('PATCH'),
      delete: send('DELETE'),
    },
  } as unknown as McpToolContext;
  const result = (await runTool(ctx, tool(name), args)) as {
    content: Array<{ text: string }>;
  };
  return { sent, text: result.content[0].text };
}

const CHOICE = [{ component: 'cache', use: 'copy' }];
const SURE = { confirm: 'Shop' };
const versions = [{ component: 'api', from: 'pull_request', ref: '42' }];

describe('stack copy tools', () => {
  it('writes only through routes that wait for a person when an agent calls', () => {
    const asks = [
      StackInstancesController,
      StackInstanceController,
      StackClonesController,
      StackInstanceSettingsController,
      StackInstanceDefaultsController,
    ]
      .flatMap((controller) =>
        Object.getOwnPropertyNames(controller.prototype).map((method) =>
          Reflect.getMetadata(
            ACTION_CYCLE_KEY,
            (controller.prototype as unknown as Record<string, object>)[method],
          ),
        ),
      )
      .filter(Boolean)
      .map((declared) => declared.action);
    const writes = STACK_COPY_TOOLS.flatMap((t) => t.routes ?? []).filter(
      (route) => !route.startsWith('GET ') && !route.endsWith('/address-keys'),
    );
    expect([...new Set(writes)].sort()).toEqual([...new Set(asks)].sort());
  });

  it('asks every time for what gives up on a copy or takes real data, and lets a person allow removing temporary ones', () => {
    const always = STACK_COPY_TOOLS.filter((t) =>
      (t.routes ?? []).some((route) => ALWAYS_ASK_ACTIONS.has(route)),
    ).map((t) => t.name);
    expect(always.sort()).toEqual([
      'stack_clone_abandon',
      'stack_clone_retry_with_data',
      'stack_clone_with_data',
      'stack_instance_abandon',
      'stack_instance_create_with_data',
      'stack_instance_recreate_with_data',
    ]);
    expect(
      STACK_COPY_TOOLS.filter((t) => SCOPE_TIER[t.scope] === 'destructive').map(
        (t) => t.name,
      ),
    ).toEqual(['stack_instance_delete', 'stack_clone_abandon']);
  });

  it('takes a network and open addresses where one is made, and asks a person each time for the second', () => {
    const inputOf = (name: string) =>
      z.object(STACK_COPY_TOOLS.find((t) => t.name === name).inputSchema);
    const at = {
      projectId: '11111111-1111-4111-8111-111111111111',
      stackId: '11111111-1111-4111-8111-111111111111',
    };
    const network = {
      mode: 'listed',
      addresses: [
        { address: '198.51.100.7', ports: [{ port: 5432, protocol: 'TCP' }] },
      ],
    };
    for (const name of [
      'stack_instance_plan',
      'stack_instance_create',
      'stack_instance_defaults_set',
    ]) {
      const asked = { ...at, network, signIn: false };
      expect(inputOf(name).parse(asked)).toMatchObject(asked);
    }
    const declared = [
      StackInstancesController.prototype.create,
      StackInstanceDefaultsController.prototype.set,
    ].map((method) => Reflect.getMetadata(ACTION_CYCLE_KEY, method));
    for (const { everyTime } of declared) {
      expect(everyTime.asks({ signIn: false })).toBe(true);
      expect(everyTime.asks({ signIn: true, network })).toBe(false);
      expect(everyTime.consequence).toMatch(/anybody/i);
    }
  });

  it('says how long the original would be stopped, and leaves asking for it to a person', () => {
    const real = STACK_COPY_TOOLS.filter((t) =>
      /with_data$|real_data$/.test(t.name),
    );
    expect(real).toHaveLength(8);
    for (const { name, description, inputSchema } of real) {
      expect(Object.keys(inputSchema)).not.toContain('stopOriginal');
      if (!name.includes('plan')) continue;
      expect(description).toContain('realData.stop says how long');
      expect(description).toContain('--stop-original');
    }
  });

  const CONFIRMS = [
    'stack_instance_create_with_data',
    'stack_instance_recreate_with_data',
    'stack_clone_with_data',
    'stack_clone_retry_with_data',
  ];
  const givenData = (name: string, databases: object[], more: object = {}) => ({
    projectId: P,
    ...(/^stack_instance_(recreate|plan_real)/.test(name)
      ? { instanceId: I }
      : { stackId: S }),
    ...(/^stack_clone_(plan_)?with/.test(name) ? { name: 'Two' } : {}),
    ...more,
    databases,
  });

  it('sends the choice the plan showed, and has no place for what only a person may say', async () => {
    const shown = [
      {
        component: 'db',
        use: 'copy',
        from: 'backup',
        artifactId: I,
        at: AT,
      },
      { component: 'cache', use: 'empty' },
      { component: 'other', use: 'copy', from: 'backup', fresh: true },
    ];
    for (const name of CONFIRMS) {
      const { sent } = await call(name, givenData(name, shown, SURE));
      expect(sent).toHaveLength(1);
      expect(sent[0][2]).toMatchObject({ databases: shown, confirm: 'Shop' });
      const taken = (more: object) =>
        toolInputSchema(tool(name).inputSchema).safeParse(
          givenData(name, [{ ...CHOICE[0], ...more }], SURE),
        );
      expect(taken({}).success).toBe(true);
      const held = taken({ confirm: 'messages' });
      expect(held.success).toBe(false);
      expect(held.error.message).toContain('--data');
      expect(tool(name).description).toMatch(
        /without databases .*(refused|chosen when the copy was asked for)/,
      );
      expect(tool(name).description).toContain('in the dashboard');
    }
    for (const name of [
      'stack_instance_plan_with_data',
      'stack_instance_plan_real_data',
      'stack_clone_plan_with_data',
      'stack_clone_plan_real_data',
    ]) {
      expect(
        toolInputSchema(tool(name).inputSchema).safeParse(
          givenData(name, CHOICE),
        ).success,
      ).toBe(true);
    }
  });

  it('keeps what only an administrator may do off the keys that change applications', () => {
    expect(
      STACK_COPY_TOOLS.filter((t) => t.scope === MCP_SCOPE.INFRA_WRITE).map(
        (t) => t.name,
      ),
    ).toEqual([
      'stack_instance_abandon',
      'stack_instance_limits_get',
      'stack_instance_limits_set',
    ]);
  });

  it('offers none of them to a sandbox guest', () => {
    expect(STACK_COPY_TOOLS.filter((t) => isOfferedToGuest(t))).toEqual([]);
  });

  it.each(['stack_instance_plan', 'stack_instance_create', 'stack_clone'])(
    '%s has no place for the value of a variable',
    (name) => {
      const base = { projectId: P, stackId: S, name: 'copy' };
      const given = (answer: object) => {
        const { name: copy, ...rest } = base;
        return toolInputSchema(tool(name).inputSchema).safeParse({
          ...rest,
          ...(name === 'stack_clone' ? { name: copy } : {}),
          answers: [{ component: 'api', name: 'API_KEY', ...answer }],
        }).success;
      };
      expect(given({ use: 'nothing' })).toBe(true);
      expect(given({ use: 'source' })).toBe(true);
      expect(given({ use: 'value', value: 'x' })).toBe(false);
      expect(
        JSON.stringify(z.toJSONSchema(z.object(tool(name).inputSchema))),
      ).not.toContain('"value"');
      expect(tool(name).description).toMatch(/app_variable_request|plan first/);
    },
  );

  it('asks for the same thing when it plans and when it makes', async () => {
    const body = {
      versions,
      answers: [{ component: 'api', name: 'MAIL_URL', use: 'source' }],
      expiresAt: AT,
      originKey: 'checkout-42',
    };
    const plan = await call('stack_instance_plan', {
      projectId: P,
      stackId: S,
      ...body,
    });
    const make = await call('stack_instance_create', {
      projectId: P,
      stackId: S,
      ...body,
    });
    expect(plan.sent).toEqual([['POST', `${STACK}/instances/plan`, body]]);
    expect(make.sent).toEqual([['POST', `${STACK}/instances`, body]]);
  });

  it.each([
    [
      'stack_instance_list',
      { projectId: P, stackId: S },
      ['GET', `${STACK}/instances`],
    ],
    [
      'stack_instance_list',
      { projectId: P, stackId: S, includeRemoved: true },
      ['GET', `${STACK}/instances?includeRemoved=true`],
    ],
    ['stack_instance_get', { projectId: P, instanceId: I }, ['GET', INSTANCE]],
    [
      'stack_instance_update',
      { projectId: P, instanceId: I, versions },
      ['PATCH', INSTANCE, { versions }],
    ],
    [
      'stack_instance_extend',
      { projectId: P, instanceId: I, expiresAt: AT },
      ['PATCH', INSTANCE, { expiresAt: AT }],
    ],
    [
      'stack_instance_retry',
      { projectId: P, instanceId: I, dataChecked: true },
      ['POST', `${INSTANCE}/retry`, { dataChecked: true }],
    ],
    [
      'stack_instance_sleep',
      { projectId: P, instanceId: I },
      ['POST', `${INSTANCE}/sleep`],
    ],
    [
      'stack_instance_wake',
      { projectId: P, instanceId: I },
      ['POST', `${INSTANCE}/wake`],
    ],
    [
      'stack_instance_open_addresses',
      { projectId: P, instanceId: I },
      ['POST', `${INSTANCE}/address-keys`],
    ],
    [
      'stack_instance_plan_with_data',
      { projectId: P, stackId: S, originKey: 'x-1', databases: CHOICE },
      [
        'POST',
        `${STACK}/instances/from-production/plan`,
        { originKey: 'x-1', databases: CHOICE },
      ],
    ],
    [
      'stack_instance_create_with_data',
      { projectId: P, stackId: S, confirm: 'Shop', withoutAnonymization: true },
      [
        'POST',
        `${STACK}/instances/from-production`,
        { confirm: 'Shop', withoutAnonymization: true },
      ],
    ],
    [
      'stack_instance_plan_real_data',
      { projectId: P, instanceId: I, databases: CHOICE },
      [
        'POST',
        `${INSTANCE}/recreate-from-production/plan`,
        { databases: CHOICE },
      ],
    ],
    [
      'stack_instance_recreate_with_data',
      { projectId: P, instanceId: I, confirm: 'Shop' },
      ['POST', `${INSTANCE}/recreate-from-production`, { confirm: 'Shop' }],
    ],
    [
      'stack_instance_removal_preview',
      { projectId: P, instanceId: I },
      ['GET', `${INSTANCE}/removal-preview`],
    ],
    [
      'stack_instance_delete',
      { projectId: P, instanceId: I },
      ['DELETE', INSTANCE],
    ],
    [
      'stack_instance_abandon',
      { projectId: P, instanceId: I },
      ['POST', `${INSTANCE}/abandon`],
    ],
    ['stack_instance_limits_get', {}, ['GET', '/stack-instance-settings']],
    [
      'stack_instance_limits_set',
      { perStack: 3, sleepAfterHours: null },
      [
        'PUT',
        '/stack-instance-settings',
        { perStack: 3, sleepAfterHours: null },
      ],
    ],
    [
      'stack_clone_plan',
      { projectId: P, stackId: S, name: 'shop two', toProjectId: Q },
      ['POST', `${STACK}/clone/plan`, { name: 'shop two', projectId: Q }],
    ],
    [
      'stack_clone',
      { projectId: P, stackId: S, name: 'shop two' },
      ['POST', `${STACK}/clone`, { name: 'shop two' }],
    ],
    [
      'stack_clone_plan_with_data',
      {
        projectId: P,
        stackId: S,
        name: 'shop two',
        toProjectId: Q,
        databases: CHOICE,
      },
      [
        'POST',
        `${STACK}/clone/from-production/plan`,
        { name: 'shop two', projectId: Q, databases: CHOICE },
      ],
    ],
    [
      'stack_clone_with_data',
      { projectId: P, stackId: S, name: 'shop two', confirm: 'Shop' },
      [
        'POST',
        `${STACK}/clone/from-production`,
        { name: 'shop two', confirm: 'Shop' },
      ],
    ],
    [
      'stack_clone_plan_real_data',
      { projectId: P, stackId: S, databases: CHOICE },
      [
        'POST',
        `${STACK}/cloning/retry-from-production/plan`,
        { databases: CHOICE },
      ],
    ],
    [
      'stack_clone_retry_with_data',
      { projectId: P, stackId: S, confirm: 'Shop', withoutAnonymization: true },
      [
        'POST',
        `${STACK}/cloning/retry-from-production`,
        { confirm: 'Shop', withoutAnonymization: true },
      ],
    ],
    [
      'stack_clone_status',
      { projectId: P, stackId: S },
      ['GET', `${STACK}/cloning`],
    ],
    [
      'stack_clone_retry',
      { projectId: P, stackId: S },
      ['POST', `${STACK}/cloning/retry`, {}],
    ],
    [
      'stack_clone_abandon',
      { projectId: P, stackId: S },
      ['DELETE', `${STACK}/cloning`],
    ],
  ])(
    '%s sends what it was given, and nothing else',
    async (name, args, sent) => {
      expect((await call(name, args)).sent).toEqual([sent]);
    },
  );

  it('refuses an extension given as a length of time, which an approval could not match', () => {
    expect(
      toolInputSchema(tool('stack_instance_extend').inputSchema).safeParse({
        projectId: P,
        instanceId: I,
        expiresAt: '3d',
      }).success,
    ).toBe(false);
  });

  it('says a copy that is done, which the API answers with nothing', async () => {
    const { text } = await call(
      'stack_clone_status',
      { projectId: P, stackId: S },
      null,
    );
    expect(text).toBe('null');
  });
});

const NOTE = 'What is in it now is removed first.';
const PLANS = STACK_COPY_TOOLS.filter((t) => /_plan/.test(t.name)).map(
  (t) => t.name,
);

it('has the plans of copies', () => {
  expect(PLANS.length).toBeGreaterThanOrEqual(6);
});

it.each(PLANS)(
  'says each note once in %s, with its code, also inside what it holds',
  async (name) => {
    const both = {
      notes: [NOTE],
      noted: [{ code: 'data_replaced', message: NOTE }],
    };
    const { text } = await call(
      name,
      { projectId: P, stackId: S, instanceId: I, name: 'Shop two' },
      { possible: true, ...both, realData: { ...both, stop: both } },
    );
    expect(text.split(NOTE)).toHaveLength(4);
    expect(text.split('data_replaced')).toHaveLength(4);
    expect(text).not.toContain('"notes"');
  },
);

it('keeps the notes that have no codes beside them', async () => {
  const { text } = await call(
    'stack_instance_get',
    { projectId: P, instanceId: I },
    { data: { notes: ['A step was left out.'] } },
  );
  expect(text).toContain('A step was left out.');
});
