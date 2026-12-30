import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { MCP_SCOPE } from '../../mcp/constants/mcp-scopes';
import { AdminGuard } from './admin.guard';

const guard = new AdminGuard({
  getAllAndOverride: () => true,
} as unknown as Reflector);
const asked = (user: object) =>
  guard.canActivate({
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext);

describe('what configures the installation', () => {
  it('opens to an administrator, and to a key without limits', () => {
    expect(asked({ isAdmin: true })).toBe(true);
    expect(
      asked({
        isAdmin: true,
        scopes: ['openid', 'profile'],
        applicationIds: [],
        projectIds: [],
      }),
    ).toBe(true);
  });

  it.each([
    ['one project', { projectIds: ['p1'] }],
    ['one application', { applicationIds: ['a1'] }],
    ['some scopes', { scopes: [MCP_SCOPE.APP_READ] }],
  ])("refuses an administrator's key limited to %s", (_what, limits) => {
    expect(() => asked({ isAdmin: true, ...limits })).toThrow(
      ForbiddenException,
    );
  });

  it('refuses somebody who is not an administrator', () => {
    expect(() => asked({ isAdmin: false, roles: {} })).toThrow(
      ForbiddenException,
    );
  });
});
