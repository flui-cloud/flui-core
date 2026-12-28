jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));

import { ApplicationEventsGateway } from './application-events.gateway';
import { ApplicationAccessService } from '../services/application-access.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IdentityRole } from '../../auth/entities/user.entity';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';

const person = (userId: string, isAdmin = false): AuthenticatedUser => ({
  userId,
  email: `${userId}@try.flui.cloud`,
  roles: {},
  role: IdentityRole.USER,
  isAdmin,
});

const socket = (user: AuthenticatedUser | undefined) => {
  const joined: string[] = [];
  const emitted: { event: string; payload: unknown }[] = [];
  return {
    id: 'socket-1',
    data: { user },
    join: (room: string) => joined.push(room),
    leave: jest.fn(),
    emit: (event: string, payload: unknown) => emitted.push({ event, payload }),
    joined,
    emitted,
  };
};

/**
 * Two sandbox guests, and the door the HTTP fence is not standing in.
 *
 * Proved live before it was closed: guest 2 named guest 1's application, was
 * joined without a question, and received the rollout progress of a restart
 * guest 1's agent had started — completion snapshot, namespace and deployment
 * name included. The route that answers the same data has asked
 * `AppAccessGuard` all along.
 */
describe('subscribing to an application room', () => {
  const build = (opts: {
    app?: { id: string } | null;
    mayRead?: boolean;
    build?: {
      id: string;
      applicationId: string | null;
      operationId?: string | null;
    } | null;
    operation?: { userId?: string | null } | null;
    sections?: { key: string; level: string }[];
    withheld?: string[];
    guest?: boolean;
  }) => {
    const applications = {
      findOne: jest.fn().mockResolvedValue(opts.app ?? null),
    };
    const access = {
      originalIn: async () => ({}),
      can: jest.fn((_u: unknown, action: string) =>
        Promise.resolve(
          (opts.mayRead ?? false) && !(opts.withheld ?? []).includes(action),
        ),
      ),
    };
    const builds = {
      findOne: jest.fn().mockResolvedValue(opts.build ?? null),
    };
    const operations = {
      findOne: jest.fn().mockResolvedValue(opts.operation ?? null),
    };
    const policy = {
      resolveAccess: jest.fn().mockResolvedValue({ isSandbox: !!opts.guest }),
      resolveSectionAccess: jest.fn().mockResolvedValue(opts.sections ?? []),
      check: jest.fn((_p: unknown, action: string) =>
        Promise.resolve(!(opts.withheld ?? []).includes(action)),
      ),
    };
    return {
      gateway: new ApplicationEventsGateway(
        {} as never,
        applications as never,
        access as never,
        builds as never,
        operations as never,
        policy as never,
      ),
      access,
    };
  };

  it('joins the owner', async () => {
    const { gateway, access } = build({ app: { id: 'a1' }, mayRead: true });
    const client = socket(person('owner'));

    await gateway.handleSubscribe({ appId: 'a1' }, client as never);

    expect(client.joined).toEqual(['application:a1', 'application-data:a1']);
    expect(access.can).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'owner' }),
      IAM_PERMISSION.APP_READ,
      { id: 'a1' },
    );
  });

  it('puts a guest in the room told only what a guest may know', async () => {
    const { gateway } = build({
      app: { id: 'a1' },
      mayRead: true,
      guest: true,
      withheld: [IAM_PERMISSION.DATA_ACCESS],
    });
    const client = socket(person('visitor'));

    await gateway.handleSubscribe({ appId: 'a1' }, client as never);

    expect(client.joined).toEqual(['application:a1', 'application-guests:a1']);
  });

  it('keeps a reader without data:access out of the room that carries logs and crash evidence', async () => {
    const { gateway } = build({
      app: { id: 'a1' },
      mayRead: true,
      withheld: [IAM_PERMISSION.DATA_ACCESS],
    });
    const client = socket(person('viewer'));

    await gateway.handleSubscribe({ appId: 'a1' }, client as never);

    expect(client.joined).toEqual(['application:a1']);
  });

  it('refuses a guest naming another guest’s application', async () => {
    const { gateway } = build({ app: { id: 'a1' }, mayRead: false });
    const client = socket(person('other-guest'));

    await gateway.handleSubscribe({ appId: 'a1' }, client as never);

    expect(client.joined).toEqual([]);
    expect(client.emitted).toEqual([
      {
        event: 'subscription:refused',
        payload: { appId: 'a1', reason: 'not_found' },
      },
    ]);
  });

  /** An application nobody has and one somebody else has answer alike. */
  it('says the same thing about an id that names nothing', async () => {
    const { gateway } = build({ app: null });
    const client = socket(person('other-guest'));

    await gateway.handleSubscribe({ appId: 'ghost' }, client as never);

    expect(client.emitted[0]).toEqual({
      event: 'subscription:refused',
      payload: { appId: 'ghost', reason: 'not_found' },
    });
  });

  it('refuses an unauthenticated socket without asking anything', async () => {
    const { gateway, access } = build({ app: { id: 'a1' }, mayRead: true });
    const client = socket(undefined);

    await gateway.handleSubscribe({ appId: 'a1' }, client as never);

    expect(client.joined).toEqual([]);
    expect(access.can).not.toHaveBeenCalled();
  });

  it('lets an admin through without resolving access', async () => {
    const { gateway, access } = build({ app: { id: 'a1' }, mayRead: false });
    const client = socket(person('operator', true));

    await gateway.handleSubscribe({ appId: 'a1' }, client as never);

    expect(client.joined).toEqual(['application:a1', 'application-data:a1']);
    expect(access.can).not.toHaveBeenCalled();
  });

  /**
   * The build room carries log lines, which is the most revealing stream here.
   * It is answered by the application the build belongs to.
   */
  describe('the build room', () => {
    it('joins the owner of the application the build belongs to', async () => {
      const { gateway } = build({
        app: { id: 'a1' },
        mayRead: true,
        build: { id: 'b1', applicationId: 'a1' },
      });
      const client = socket(person('owner'));

      await gateway.handleBuildSubscribe({ buildId: 'b1' }, client as never);

      expect(client.joined).toEqual(['build:b1']);
    });

    it('refuses everybody else', async () => {
      const { gateway } = build({
        app: { id: 'a1' },
        mayRead: false,
        build: { id: 'b1', applicationId: 'a1' },
      });
      const client = socket(person('other-guest'));

      await gateway.handleBuildSubscribe({ buildId: 'b1' }, client as never);

      expect(client.joined).toEqual([]);
      expect(client.emitted[0]).toEqual({
        event: 'subscription:refused',
        payload: { buildId: 'b1', reason: 'not_found' },
      });
    });

    it('refuses the owner of the application when data:access is withheld', async () => {
      const { gateway } = build({
        app: { id: 'a1' },
        mayRead: true,
        build: { id: 'b1', applicationId: 'a1' },
        withheld: [IAM_PERMISSION.DATA_ACCESS],
      });
      const client = socket(person('owner'));

      await gateway.handleBuildSubscribe({ buildId: 'b1' }, client as never);

      expect(client.joined).toEqual([]);
      expect(client.emitted[0]).toEqual({
        event: 'subscription:refused',
        payload: { buildId: 'b1', reason: 'not_found' },
      });
    });

    it('refuses a build id that names nothing', async () => {
      const { gateway } = build({ app: { id: 'a1' }, mayRead: true });
      const client = socket(person('owner'));

      await gateway.handleBuildSubscribe({ buildId: 'ghost' }, client as never);

      expect(client.joined).toEqual([]);
    });

    /**
     * The wizard builds before the application exists, so this room has no
     * application to ask about. Closing it on that basis shut the deploy wizard
     * out of its own progress — including for an operator.
     */
    it('joins whoever started a build that has no application yet', async () => {
      const { gateway } = build({
        build: { id: 'b1', applicationId: null, operationId: 'op-1' },
        operation: { userId: 'owner' },
      });
      const client = socket(person('owner'));

      await gateway.handleBuildSubscribe({ buildId: 'b1' }, client as never);

      expect(client.joined).toEqual(['build:b1']);
    });

    it('refuses somebody else the same room', async () => {
      const { gateway } = build({
        build: { id: 'b1', applicationId: null, operationId: 'op-1' },
        operation: { userId: 'owner' },
      });
      const client = socket(person('other-guest'));

      await gateway.handleBuildSubscribe({ buildId: 'b1' }, client as never);

      expect(client.joined).toEqual([]);
    });

    it('refuses a build nobody is recorded as having started', async () => {
      const { gateway } = build({
        build: { id: 'b1', applicationId: null, operationId: null },
      });
      const client = socket(person('somebody'));

      await gateway.handleBuildSubscribe({ buildId: 'b1' }, client as never);

      expect(client.joined).toEqual([]);
    });
  });
});

/**
 * The administrator's agent key, on the path no HTTP guard watches.
 *
 * Decision 119. A key is issued *as* its principal, so a key an administrator
 * minted for `mcp:app:read` arrives here with `isAdmin: true` — and the line
 * that used to stand here, `if (user.isAdmin) return true`, handed it that
 * person's entire weight. `credentialCeiling` had two callers and both were
 * HTTP guards, so nothing on a socket ever asked.
 *
 * The pair below is the whole point: the same administrator, once as a browser
 * session and once as a scoped key, must not get the same answer.
 */
describe('an administrator’s agent key does not inherit the bypass', () => {
  const gatewayFor = (mayRead: boolean) =>
    new ApplicationEventsGateway(
      {} as never,
      { findOne: jest.fn().mockResolvedValue({ id: 'a1' }) } as never,
      {
        can: jest.fn().mockResolvedValue(mayRead),
        originalIn: async () => ({}),
      } as never,
      { findOne: jest.fn() } as never,
      { findOne: jest.fn() } as never,
      {
        resolveAccess: jest.fn().mockResolvedValue({ isSandbox: false }),
        resolveSectionAccess: jest.fn().mockResolvedValue([]),
      } as never,
    );

  const keyed = (scopes: string[]): AuthenticatedUser => ({
    ...person('admin', true),
    scopes,
  });

  it('admits the administrator when no ceiling is declared', async () => {
    const client = socket(person('admin', true));
    await gatewayFor(false).handleSubscribe({ appId: 'a1' }, client as never);
    expect(client.joined).toEqual(['application:a1', 'application-data:a1']);
  });

  it('refuses a read-only key on a write action it does not carry', async () => {
    // `mcp:catalog:read` carries `app:read` and nothing else, so the read is
    // still allowed — what it must not do is arrive as an administrator.
    const client = socket(keyed(['mcp:catalog:read']));
    await gatewayFor(false).handleSubscribe({ appId: 'a1' }, client as never);
    expect(client.joined).toEqual([]);
  });

  it('still joins a scoped key whose scopes carry the read and whose IAM says yes', async () => {
    // `mcp:app:read` reached data before `data:access` existed, and keeps it.
    const client = socket(keyed(['mcp:app:read']));
    await gatewayFor(true).handleSubscribe({ appId: 'a1' }, client as never);
    expect(client.joined).toEqual(['application:a1', 'application-data:a1']);
  });

  it('refuses a key whose scopes do not carry app:read at all, before reading the row', async () => {
    const applications = { findOne: jest.fn() };
    const gateway = new ApplicationEventsGateway(
      {} as never,
      applications as never,
      {
        can: jest.fn().mockResolvedValue(true),
        originalIn: async () => ({}),
      } as never,
      { findOne: jest.fn() } as never,
      { findOne: jest.fn() } as never,
      {
        resolveAccess: jest.fn().mockResolvedValue({ isSandbox: false }),
        resolveSectionAccess: jest.fn().mockResolvedValue([]),
      } as never,
    );
    const client = socket(keyed(['mcp:mail:read']));

    await gateway.handleSubscribe({ appId: 'a1' }, client as never);

    expect(client.joined).toEqual([]);
    // Not read at all: the refusal comes from the credential, so it cannot
    // reveal whether the application exists.
    expect(applications.findOne).not.toHaveBeenCalled();
  });
});

/**
 * The build room streams the build's log lines, a read of data like the HTTP
 * route for the same lines, which the audit middleware records: the socket
 * must audit it too.
 */
describe('subscribing to a build room is audited', () => {
  const gatewayFor = (opts: { mayRead: boolean; withheld?: string[] }) => {
    const record = jest.fn().mockResolvedValue(undefined);
    const gateway = new ApplicationEventsGateway(
      {} as never,
      { findOne: jest.fn().mockResolvedValue({ id: 'a1' }) } as never,
      {
        can: jest.fn((_u: unknown, action: string) =>
          Promise.resolve(
            opts.mayRead && !(opts.withheld ?? []).includes(action),
          ),
        ),
      } as never,
      {
        findOne: jest.fn().mockResolvedValue({ id: 'b1', applicationId: 'a1' }),
      } as never,
      { findOne: jest.fn() } as never,
      {
        resolveSectionAccess: jest.fn().mockResolvedValue([]),
        check: jest.fn((_p: unknown, action: string) =>
          Promise.resolve(!(opts.withheld ?? []).includes(action)),
        ),
      } as never,
      { record } as never,
    );
    return { gateway, record };
  };

  it('records an accepted subscription as a read of data', async () => {
    const { gateway, record } = gatewayFor({ mayRead: true });

    await gateway.handleBuildSubscribe(
      { buildId: 'b1' },
      socket(person('owner')) as never,
    );

    expect(record).toHaveBeenCalledWith({
      userId: 'owner',
      email: 'owner@try.flui.cloud',
      actorKind: 'user',
      actorKeyId: null,
      action: 'build log subscribed',
      target: { buildId: 'b1' },
      outcome: 'ok',
      dataAccess: true,
    });
  });

  it('records a refused subscription', async () => {
    const { gateway, record } = gatewayFor({
      mayRead: true,
      withheld: [IAM_PERMISSION.DATA_ACCESS],
    });

    await gateway.handleBuildSubscribe(
      { buildId: 'b1' },
      socket(person('operator')) as never,
    );

    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'operator',
        target: { buildId: 'b1' },
        outcome: 'refused',
        dataAccess: true,
      }),
    );
  });

  it('keeps working when no audit service is wired', async () => {
    const gateway = new ApplicationEventsGateway(
      {} as never,
      { findOne: jest.fn().mockResolvedValue({ id: 'a1' }) } as never,
      {
        can: jest.fn().mockResolvedValue(true),
        originalIn: async () => ({}),
      } as never,
      {
        findOne: jest.fn().mockResolvedValue({ id: 'b1', applicationId: 'a1' }),
      } as never,
      { findOne: jest.fn() } as never,
      { check: jest.fn().mockResolvedValue(true) } as never,
    );
    const client = socket(person('owner'));

    await gateway.handleBuildSubscribe({ buildId: 'b1' }, client as never);

    expect(client.joined).toEqual(['build:b1']);
  });
});

describe('what reaches the data room of an application', () => {
  const emitted = () => {
    const sent: { room: string; event: string; payload: unknown }[] = [];
    const gateway = new ApplicationEventsGateway(
      {} as never,
      {} as never,
      { originalIn: async () => ({}) } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const target = (room: string, except?: string) => ({
      except: (other: string) => target(room, other),
      emit: (event: string, payload: unknown) =>
        sent.push({
          room: except ? `${room} except ${except}` : room,
          event,
          payload,
        }),
    });
    (gateway as unknown as { server: unknown }).server = {
      to: (room: string) => target(room),
    };
    return { gateway, sent };
  };

  it('sends crash diagnoses and build logs only there, and build progress to every reader', async () => {
    const { gateway, sent } = emitted();

    await gateway.emitCrashDiagnosis('a1', { id: 'd1' } as never);
    gateway.emitBuildLog('a1', { buildId: 'b1', line: 'npm ci' } as never);
    gateway.emitBuildLog(null, { buildId: 'b2', line: 'npm ci' } as never);
    gateway.emitBuildStarted('a1', { buildId: 'b1', branch: 'main' } as never);

    expect(sent.map((s) => [s.room, s.event])).toEqual([
      ['application-data:a1', 'application:crash-diagnosis'],
      ['application-data:a1', 'application:build:log'],
      ['build:b2', 'application:build:log'],
      ['application:a1', 'application:build:started'],
    ]);
  });

  it('tells guests of a rollout without the namespace and the nodes, and everybody else in full', () => {
    const { gateway, sent } = emitted();
    const snapshot = {
      namespace: 'user-operator',
      pods: [{ name: 'web-1', node: 'worker-3', phase: 'Running' }],
    };

    gateway.emitRolloutCompleted('a1', {
      appId: 'a1',
      runtimeSnapshot: snapshot,
    } as never);

    expect(sent.map((s) => s.room)).toEqual([
      'application:a1 except application-guests:a1',
      'application-guests:a1',
    ]);
    expect(
      (sent[0].payload as { runtimeSnapshot: unknown }).runtimeSnapshot,
    ).toEqual(snapshot);
    expect(
      (sent[1].payload as { runtimeSnapshot: unknown }).runtimeSnapshot,
    ).toEqual({
      pods: [{ name: 'web-1', phase: 'Running' }],
    });
  });
});

/** An application of a temporary instance, by what is known of the data in it. */
describe('data of the original in a temporary instance', () => {
  const REAL = { databases: ['db'], copied: ['db'], checked: {} };
  const of = (real: object | undefined, realData?: object) => ({
    state: 'ready',
    data: { runs: [{ kind: 'copy' }], renewed: 1, real },
    realData,
  });
  const RAW = of({ ...REAL, state: 'preparing' }, { generation: 1 });
  const PEOPLE = of({ ...REAL, state: 'ready' }, { generation: 1 });
  const AWAITED = { ...of(undefined, { generation: 2 }) };
  const EMPTY = of(undefined);
  const KEY = { ...person('ci', true), temporaryInstancesOnly: true };

  const world = (instance: object | 'broken') => {
    const app = { id: 'a1', stackInstanceId: 'i1', projectId: 'p' };
    const access = new ApplicationAccessService(
      {
        resolveAccess: async () => ({ isAdmin: true, isSandbox: false }),
      } as never,
      {
        manager: {
          findOne: async (entity: { name: string }) => {
            if (instance === 'broken') throw new Error('no database');
            return entity.name === 'StackInstanceEntity' ? instance : app;
          },
        },
      } as never,
      {} as never,
      {} as never,
    );
    const gateway = new ApplicationEventsGateway(
      {} as never,
      { findOne: async () => app } as never,
      access,
      {} as never,
      {} as never,
      { resolveAccess: async () => ({ isSandbox: false }) } as never,
    );
    const sockets: ReturnType<typeof socket>[] = [];
    const reach = (to: string, except?: string) => ({
      except: (room: string) => reach(to, room),
      emit: (event: string, payload: unknown) =>
        sockets
          .filter((s) => s.joined.includes(to) && !s.joined.includes(except))
          .forEach((s) => s.emit(event, payload)),
    });
    (gateway as unknown as { server: unknown }).server = {
      to: (room: string) => reach(room),
    };
    return {
      subscribe: async (user: AuthenticatedUser) => {
        const s = socket(user);
        await gateway.handleSubscribe({ appId: 'a1' }, s as never);
        sockets.push(s);
        return s;
      },
      crash: async () => {
        await gateway.emitCrashDiagnosis('a1', { id: 'd1' } as never);
        return (s: ReturnType<typeof socket>) =>
          s.emitted.some((e) => e.event === 'application:crash-diagnosis');
      },
      becomes: (next: object | 'broken') => (instance = next),
    };
  };

  it('lets nobody into the room of its data while only Flui may touch it', async () => {
    const w = world(RAW);
    expect((await w.subscribe(person('boss', true))).joined).toEqual([
      'application:a1',
    ]);
  });

  it('lets no limited key in where people or a key of the original may be', async () => {
    for (const held of [
      RAW,
      PEOPLE,
      AWAITED,
      of(undefined, { generation: 1, carriesKeys: true }),
    ]) {
      const w = world(held);
      expect((await w.subscribe(KEY)).joined).not.toContain(
        'application-data:a1',
      );
    }
    expect((await world(EMPTY).subscribe(KEY)).joined).toContain(
      'application-data:a1',
    );
  });

  it('asks again when a crash is sent, for whoever came in before', async () => {
    const w = world(EMPTY);
    const boss = await w.subscribe(person('boss', true));
    const key = await w.subscribe(KEY);

    w.becomes(RAW);
    let got = await w.crash();
    expect([got(boss), got(key)]).toEqual([false, false]);

    w.becomes('broken');
    got = await w.crash();
    expect([got(boss), got(key)]).toEqual([false, false]);

    w.becomes(PEOPLE);
    got = await w.crash();
    expect([got(boss), got(key)]).toEqual([true, false]);
  });

  it('sends it to all of them where nothing of the original is', async () => {
    const w = world(EMPTY);
    const boss = await w.subscribe(person('boss', true));
    const key = await w.subscribe(KEY);
    const got = await w.crash();
    expect([got(boss), got(key)]).toEqual([true, true]);
  });
});
