/* eslint-disable sonarjs/assertions-in-tests --
   The assertion here is supertest's own `.expect(status)`, which throws on a
   mismatch. The rule only recognises a global `expect()` and reads these as
   assertion-free. */

jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { SANDBOX_SIGN_IN_REQUIRED_CODE } from './constants/sandbox-visitor';
import {
  All,
  Controller,
  Delete,
  Get,
  INestApplication,
  Post,
  Put,
  UseInterceptors,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { SandboxFenceGuard } from './guards/sandbox-fence.guard';
import {
  SANDBOX_FORBIDDEN_MESSAGE,
  SANDBOX_NOT_IN_TRIAL_CODE,
  SANDBOX_NOT_IN_TRIAL_MESSAGE,
} from './constants/sandbox-fence';
import { POLICY_ENGINE } from '../iam/interfaces/policy-engine.interface';
import { PrincipalAccess } from '../iam/interfaces/iam.types';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { IdentityRole } from '../auth/entities/user.entity';
import { SandboxScopeService } from './services/sandbox-scope.service';
import { SandboxProjectionInterceptor } from './interceptors/sandbox-projection.interceptor';
import { SANDBOX_STAND_IN_WRITE_CODE } from './stand-in/sandbox-stand-in';

/**
 * The fence over real HTTP, with the guard mounted globally exactly as the app
 * mounts it. These are the requests an agent would make on a guest's behalf: no
 * interface in the path, no button to hide.
 */

@Controller()
class Routes {
  @Get('applications/:id/logs')
  logs() {
    return { ok: true };
  }

  @Get('applications/:id/db-backup/dump')
  dump() {
    return { ok: true };
  }

  @Delete('applications/:id/volume-backups/:backupId')
  dropStoredBackup() {
    return { ok: true };
  }

  @Put('applications/:id/backup-decision')
  backupDecision() {
    return { ok: true };
  }

  @Get('applications/:id/promote/:sourceId')
  promotionPreview() {
    return { ok: true };
  }

  @Post('applications/:id/promote/:sourceId')
  promote() {
    return { ok: true };
  }

  @All([
    'applications/:appId/model-access',
    'applications/:appId/model-access/key',
    'applications/:appId/model-access/usage',
  ])
  modelAccess() {
    return { ok: true };
  }

  @Post('clusters/:clusterId/applications')
  create() {
    return { ok: true };
  }

  @Get('infrastructure/clusters')
  clusters() {
    return { ok: true };
  }

  @Get('access/ssh-keys')
  sshKeys() {
    return { ok: true };
  }

  @Get('variables/clusters/:clusterId/namespaces/:namespace')
  @UseInterceptors(SandboxProjectionInterceptor)
  variables() {
    return { ok: true };
  }

  @Get('infrastructure/clusters/:id/nodes')
  @UseInterceptors(SandboxProjectionInterceptor)
  nodes() {
    return [{ id: 'real-node' }];
  }

  @Get('infrastructure/clusters/:id')
  cluster() {
    return { ok: true };
  }

  @Put('variables/clusters/:clusterId/namespaces/:namespace/:name')
  writeVariables() {
    return { ok: true };
  }

  @Post('auth/api-keys')
  apiKeys() {
    return { ok: true };
  }

  @Get('auth/api-keys')
  listApiKeys() {
    return { ok: true };
  }

  @Delete('auth/api-keys/:id')
  revokeApiKey() {
    return { ok: true };
  }

  @Get('auth/api-key-groups')
  apiKeyGroups() {
    return { ok: true };
  }

  @Put('auth/api-keys/:id')
  renameApiKey() {
    return { ok: true };
  }

  @Post('mcp')
  mcp() {
    return { ok: true };
  }
}

const access = (over: Partial<PrincipalAccess>): PrincipalAccess => ({
  isAdmin: false,
  globalPermissions: new Set(),
  scopedGrants: [],
  isSandbox: false,
  ...over,
});

describe('SandboxFenceGuard over HTTP', () => {
  let app: INestApplication;
  let principal: AuthenticatedUser;
  let resolved: PrincipalAccess;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [Routes],
      providers: [
        { provide: APP_GUARD, useClass: SandboxFenceGuard },
        {
          provide: SandboxScopeService,
          useValue: { resolve: async () => ({ clusterId: 'c1' }) },
        },
        {
          provide: POLICY_ENGINE,
          useValue: { resolveAccess: async () => resolved },
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use(
      (req: { user: AuthenticatedUser }, _res: unknown, next: () => void) => {
        req.user = principal;
        next();
      },
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const guest = () => {
    principal = {
      userId: 'guest-1',
      email: 'guest@try.flui.cloud',
      roles: {},
      role: IdentityRole.USER,
      isAdmin: false,
    };
    resolved = access({ isSandbox: true });
  };

  const visitor = () => {
    principal = {
      userId: 'visitor-1',
      email: 'visitor-1@flui.invalid',
      roles: {},
      role: IdentityRole.USER,
      isAdmin: false,
    };
    resolved = access({ isSandbox: true, isVisitor: true });
  };

  const ordinaryUser = () => {
    principal = {
      userId: 'u-1',
      email: 'someone@example.com',
      roles: {},
      role: IdentityRole.USER,
      isAdmin: false,
    };
    resolved = access({ isSandbox: false });
  };

  const admin = () => {
    principal = {
      userId: 'a-1',
      email: 'admin@flui.cloud',
      roles: {},
      role: IdentityRole.ADMIN,
      isAdmin: true,
    };
    resolved = access({ isAdmin: true });
  };

  const http = () => request(app.getHttpServer());

  describe('a sandbox guest', () => {
    beforeEach(guest);

    it('reaches its own application', async () => {
      await http().get('/applications/app-1/logs').expect(200);
      await http().post('/clusters/c1/applications').expect(201);
    });

    // Reachable at the route; what comes back is narrowed by
    // SandboxProjectionInterceptor, which this suite does not install.
    it('names its own cluster and no other (F-106)', async () => {
      await http().post('/clusters/c1/applications').expect(201);
      await http().post('/clusters/c2/applications').expect(403);
    });

    it('reaches the cluster list, which the projection then narrows', async () => {
      await http().get('/infrastructure/clusters').expect(200);
    });

    it.each([['/access/ssh-keys', 'the SSH key surface']])(
      'is refused %s (%s)',
      async (path) => {
        const res = await http().get(path).expect(403);
        expect(res.body.code).toBe('SANDBOX_ROUTE_FORBIDDEN');
        // The constant, not a word inside it: what must not change is that the
        // refusal carries the fence's own sentence rather than a bare 403.
        expect(res.body.message).toBe(SANDBOX_FORBIDDEN_MESSAGE);
        expect(res.body.message).not.toContain('/sandbox/limits');
      },
    );

    /**
     * The platform's own variables, read by namespace, are answered from the
     * example world: the handler that reads the real ones never runs, and a
     * write is still refused.
     */
    it('reads platform variables from the example world, never the handler', async () => {
      visitor();
      const example = '/variables/clusters/example-cluster-1/namespaces';
      const res = await http().get(`${example}/flui-system`).expect(200);
      expect(res.body).toEqual([]);
      const own = await http().get(`${example}/default`).expect(200);
      expect(own.body.length).toBeGreaterThan(0);
      const write = await http()
        .put(`${example}/flui-system/flui-secrets`)
        .expect(401);
      expect(write.body.code).toBe(SANDBOX_SIGN_IN_REQUIRED_CODE);
    });

    it('answers a visitor alike for a cluster of this installation and for one that never existed', async () => {
      visitor();
      const [real, invented] = await Promise.all(
        ['c1', 'c-never-was'].map((id) =>
          http().get(`/variables/clusters/${id}/namespaces/default`),
        ),
      );
      expect(real.status).toBe(404);
      expect(real.body).toEqual(invented.body);
    });

    /**
     * The example world is a visitor's. A signed-in guest has a space of their
     * own, and a section that runs the installation is not in their trial:
     * said so on a read and on a write alike, never filled with examples.
     */
    it('keeps a guest\u2019s own application away from the installation\u2019s backup storage', async () => {
      await http().get('/applications/app-1/db-backup/dump').expect(200);
      const dropped = await http()
        .delete('/applications/app-1/volume-backups/b-1')
        .expect(403);
      expect(dropped.body.code).toBe(SANDBOX_NOT_IN_TRIAL_CODE);
      const decided = await http()
        .put('/applications/app-1/backup-decision')
        .expect(403);
      expect(decided.body.code).toBe(SANDBOX_NOT_IN_TRIAL_CODE);
    });

    it('does not hand a guest the image of an application the trial only shows', async () => {
      const path = '/applications/app-1/promote/shown-app';
      const previewed = await http().get(path).expect(403);
      expect(previewed.body.code).toBe(SANDBOX_NOT_IN_TRIAL_CODE);
      const promoted = await http().post(path).expect(403);
      expect(promoted.body.code).toBe(SANDBOX_NOT_IN_TRIAL_CODE);
    });

    it('gives a guest no model the installation pays for', async () => {
      const path = '/applications/app-1/model-access';
      for (const refused of [
        await http().get(path),
        await http().put(path),
        await http().delete(path),
        await http().post(`${path}/key`),
        await http().get(`${path}/usage`),
      ]) {
        expect(refused.status).toBe(403);
        expect(refused.body.code).toBe(SANDBOX_NOT_IN_TRIAL_CODE);
      }
    });

    it('tells a signed-in guest the installation\u2019s sections are not in the trial', async () => {
      for (const path of [
        '/variables/clusters/c1/namespaces/flui-system',
        '/infrastructure/clusters/c1',
        '/infrastructure/clusters/c1/nodes',
        '/infrastructure/clusters/example-cluster-1/nodes',
      ]) {
        const res = await http().get(path).expect(403);
        expect(res.body.code).toBe(SANDBOX_NOT_IN_TRIAL_CODE);
        expect(res.body.message).toBe(SANDBOX_NOT_IN_TRIAL_MESSAGE);
      }
      const write = await http()
        .put('/variables/clusters/c1/namespaces/flui-system/flui-secrets')
        .expect(403);
      expect(write.body.code).toBe(SANDBOX_NOT_IN_TRIAL_CODE);
      await http().get('/infrastructure/clusters').expect(200);
      await http().get('/applications/app-1/logs').expect(200);
    });

    /** The example cluster is the one id a visitor may name, on every route. */
    it('shows a visitor the example cluster and its machines, never this one', async () => {
      visitor();
      const res = await http()
        .get('/infrastructure/clusters/example-cluster-1/nodes')
        .expect(200);
      expect(res.body.map((n: { id: string }) => n.id)).not.toContain(
        'real-node',
      );
      expect(res.headers['x-flui-sandbox-level']).toBe('stand-in');
      await http()
        .get('/infrastructure/clusters/example-cluster-1')
        .expect(200);
      await http().get('/infrastructure/clusters/c1/nodes').expect(404);
      await http().get('/infrastructure/clusters/c2/nodes').expect(404);
    });

    /**
     * It may now, and this is the one door the whole trial was built to open.
     * What keeps it safe is not this list but the two gates behind it: the key
     * is refused any scope whose permission the guest does not itself hold, and
     * every call the resulting agent makes arrives back at this guard as the
     * guest. What a guest still cannot do is mint a key worth more than itself,
     * and that is `api-key-scopes.ts`, not the fence.
     */
    it('may mint itself an agent credential, and reach the agent endpoint', async () => {
      await http().post('/auth/api-keys').expect(201);
      await http().get('/auth/api-key-groups').expect(200);
      await http().post('/mcp').expect(201);
    });

    /**
     * And may switch it off again. Routes were named, not a controller, so what
     * is open is the pair that undoes the mint above — both of which read and
     * write only the caller's own keys — and nothing else on that controller.
     */
    it('may see and revoke the keys it minted', async () => {
      await http().get('/auth/api-keys').expect(200);
      await http().delete('/auth/api-keys/k1').expect(200);
    });

    it('is opened routes of the key surface, not all of it', async () => {
      const res = await http().put('/auth/api-keys/k1').expect(403);
      expect(res.body.code).toBe('SANDBOX_ROUTE_FORBIDDEN');
    });

    it('names the route it refused, so the refusal is auditable', async () => {
      const res = await http().get('/access/ssh-keys').expect(403);
      expect(res.body.route).toBe('GET /access/ssh-keys');
    });
  });

  it('leaves an ordinary user alone', async () => {
    ordinaryUser();
    await http().get('/infrastructure/clusters').expect(200);
    await http().get('/access/ssh-keys').expect(200);
  });

  it('leaves an admin alone without even resolving access', async () => {
    admin();
    resolved = access({ isSandbox: true }); // would deny, if it were consulted
    await http().get('/infrastructure/clusters').expect(200);
  });
});
