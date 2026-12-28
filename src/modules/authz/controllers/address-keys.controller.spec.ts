jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { CallHandler, ExecutionContext } from '@nestjs/common';
import { firstValueFrom, of } from 'rxjs';
import { CURRENT_API_KEY_ID } from '../../auth/strategies/api-key.strategy';
import {
  AGENT_SURFACE_HEADER,
  agentSurfaceHeader,
} from '../../auth/utils/actor-surface';
import { MaskResponseInterceptor } from '../../mask/interceptors/mask-response.interceptor';
import { SensitivityRegistry } from '../../mask/sensitivity.registry';
import { AddressKeysController } from './address-keys.controller';
import { AuthzController } from './authz.controller';

const COOKIE = '__Host-flui-gw-e1=v2.u1.9.k1.mac';
const URL = 'https://web-1.example.com';
const key = {
  component: 'web',
  url: URL,
  cookie: COOKIE,
  until: new Date(),
  reason: null,
};
const mcp = { [AGENT_SURFACE_HEADER]: agentSurfaceHeader('mcp') };
const assistant = { [AGENT_SURFACE_HEADER]: agentSurfaceHeader('assistant') };

const interceptor = new MaskResponseInterceptor(new SensitivityRegistry(), {
  get: () => 'test-mask-salt-secret',
} as never);

/** What leaves the API: everything answered goes through the mask. */
const sent = <T>(
  handler: (...args: never[]) => unknown,
  answer: T,
  headers: Record<string, string> = {},
): Promise<T> => {
  const context = {
    getType: () => 'http',
    getHandler: () => handler,
    switchToHttp: () => ({
      getRequest: () => ({ headers, user: { userId: 'u1', iat: 1 } }),
    }),
  } as unknown as ExecutionContext;
  const next = { handle: () => of(answer) } as CallHandler;
  return firstValueFrom(interceptor.intercept(context, next)) as Promise<T>;
};

describe('the keys of the addresses of an instance', () => {
  const service = { of: jest.fn(async () => ({ keys: [key] })) };
  const controller = new AddressKeysController(service as never);
  const ask = (
    headers: Record<string, string> = {},
    user: object = { userId: 'u1' },
    keyId?: string,
  ) =>
    controller.of('p1', 'i1', {
      headers,
      user,
      [CURRENT_API_KEY_ID]: keyId,
    } as never);
  beforeEach(() => service.of.mockClear());

  it('reach whoever asked, an agent included, as they are', async () => {
    const handler = AddressKeysController.prototype.of;
    for (const headers of [{}, mcp]) {
      const { keys } = await sent(handler, { keys: [key] }, headers);
      expect(keys[0]).toMatchObject({ cookie: COOKIE, url: URL });
    }
  });

  it('are hidden on a shared screen', async () => {
    const { keys } = await sent(
      AddressKeysController.prototype.of,
      { keys: [key] },
      { 'x-mask-mode': 'on' },
    );
    expect(keys[0].cookie).not.toContain('mac');
    expect(keys[0].url).not.toBe(URL);
  });

  it('are asked for with the API key, and an agent is told apart', async () => {
    await ask({}, undefined, 'k1');
    await ask(mcp, undefined, 'k1');
    expect(service.of.mock.calls.map((call: unknown[]) => call[3])).toEqual([
      { keyId: 'k1', agent: false },
      { keyId: 'k1', agent: true },
    ]);
  });

  it('are not given in a conversation, nor to a session whose limits only it knows', () => {
    expect(() => ask(assistant)).toThrow('flui stack instance access');
    const limited = { userId: 'u1', scopes: ['mcp:app:read'] };
    expect(() => ask({}, limited)).toThrow('identity provider');
    expect(service.of).not.toHaveBeenCalled();
    expect(() => ask({}, limited, 'k1')).not.toThrow();
  });
});

describe('what a relay is told to answer', () => {
  it('has the cookie that signs the browser in', async () => {
    const verdict = { status: 302, location: `${URL}/a`, setCookie: COOKIE };
    expect(
      await sent(AuthzController.prototype.decideForRelay, verdict),
    ).toEqual(verdict);
  });
});
