jest.mock('@kubernetes/client-node', () => ({}));
import { ForbiddenException } from '@nestjs/common';
import { Request } from 'express';
import { REQUIRED_SECTION_KEY } from '../iam/decorators/require-section.decorator';
import { MCP_SCOPE } from '../mcp/constants/mcp-scopes';
import { NodeAccessService } from './node-access/node-access.service';
import { PolicyEngine } from '../iam/interfaces/policy-engine.interface';
import { SecurityOverviewController } from './security-overview.controller';
import { SecurityOverviewService } from './security-overview.service';

const person = (isAdmin = false) =>
  ({ user: { userId: 'u1', email: 'a@b.c', isAdmin } }) as unknown as Request;

describe('SecurityOverviewController', () => {
  let overview: jest.Mock;
  let sections: jest.Mock;
  let markKnown: jest.Mock;
  let controller: SecurityOverviewController;

  beforeEach(() => {
    overview = jest.fn().mockResolvedValue({ state: 'ok' });
    sections = jest.fn();
    markKnown = jest.fn().mockResolvedValue({
      id: 'a1',
      address: '203.0.113.7',
      known: true,
      knownAt: new Date('2026-12-04T17:00:00Z'),
    });
    controller = new SecurityOverviewController(
      { overview } as unknown as SecurityOverviewService,
      { markKnown } as unknown as NodeAccessService,
      { resolveSectionAccess: sections } as unknown as PolicyEngine,
    );
  });

  it('gives each caller the blocks of the sections they reach', async () => {
    sections.mockResolvedValue([{ key: 'access', level: 'read-only' }]);
    await controller.get(person());
    expect(overview).toHaveBeenCalledWith('u1', {
      infrastructure: false,
      access: true,
      canRevoke: false,
    });
  });

  it('refuses only whoever reaches neither section', async () => {
    sections.mockResolvedValue([{ key: 'workloads', level: 'full' }]);
    await expect(controller.get(person())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('re-reads the vulnerability file on a check, gated like Exposure', async () => {
    await controller.check(person(true));
    expect(overview).toHaveBeenCalledWith(
      'u1',
      { infrastructure: true, access: true, canRevoke: true },
      true,
    );
    const gate = (name: 'get' | 'check') =>
      Reflect.getMetadata(
        REQUIRED_SECTION_KEY,
        SecurityOverviewController.prototype[name],
      ) as unknown;
    expect(gate('check')).toBe('infrastructure');
    expect(gate('get')).toBeUndefined();
  });

  it('lets a person mark a sign-in address as known, behind the access section', async () => {
    await expect(controller.markKnown(person(), 'a1')).resolves.toEqual({
      id: 'a1',
      address: '203.0.113.7',
      known: true,
      knownAt: '2026-12-04T17:00:00.000Z',
    });
    expect(markKnown).toHaveBeenCalledWith('a1', 'u1');
    expect(
      Reflect.getMetadata(
        REQUIRED_SECTION_KEY,
        SecurityOverviewController.prototype.markKnown,
      ),
    ).toBe('access');
  });

  it('refuses an agent credential that would mark an address as known', async () => {
    const agent = {
      user: {
        userId: 'u1',
        email: 'a@b.c',
        isAdmin: true,
        scopes: [MCP_SCOPE.INFRA_READ],
      },
    } as unknown as Request;
    await expect(controller.markKnown(agent, 'a1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(markKnown).not.toHaveBeenCalled();
  });

  it('lists what was stored before the checks to an administrator only', async () => {
    const boundaries = jest.fn().mockResolvedValue({
      foreignSecrets: [],
      reservedLabels: [],
    });
    const review = new SecurityOverviewController(
      { boundaries } as unknown as SecurityOverviewService,
      {} as unknown as NodeAccessService,
      {} as unknown as PolicyEngine,
    );
    const admin = { userId: 'u1', email: 'a@b.c', isAdmin: true };
    const as = (user: object) => ({ user }) as unknown as Request;
    for (const refused of [
      { ...admin, isAdmin: false },
      { ...admin, scopes: [MCP_SCOPE.APP_READ] },
      { ...admin, projectIds: ['p1'] },
      { ...admin, applicationIds: ['app-1'] },
    ]) {
      await expect(review.boundaryReview(as(refused))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    }
    expect(boundaries).not.toHaveBeenCalled();
    await expect(review.boundaryReview(as(admin))).resolves.toEqual({
      foreignSecrets: [],
      reservedLabels: [],
    });
  });
});
