import { CallHandler, Controller, ExecutionContext, Get } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiProperty,
  ApiPropertyOptional,
  ApiResponse,
} from '@nestjs/swagger';
import { firstValueFrom, of } from 'rxjs';
import { MaskResponseInterceptor } from './mask-response.interceptor';
import { SensitivityRegistry } from '../sensitivity.registry';
import { Sensitivity } from '../decorators/sensitivity.decorator';
import { CREDENTIAL_PLACEHOLDER } from '../utils/fake-value.util';
import { ActionRequestDto } from '../../action-cycle/dto/action-request.dto';
import { InboxItemDto } from '../../inbox/dto/inbox.dto';
import { IamRoleBindingResponseDto } from '../../iam/dto/iam-read-response.dto';
import {
  AGENT_SURFACE_HEADER,
  agentSurfaceHeader,
} from '../../auth/utils/actor-surface';

class NestedDto {
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @ApiProperty()
  email: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  label: string;
}

class TestObjectDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  id: string;

  @Sensitivity(Sensitivity.CREDENTIAL)
  @ApiProperty()
  secret: string;

  @Sensitivity(Sensitivity.CREDENTIAL)
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } })
  kv: Record<string, string>;

  @Sensitivity(Sensitivity.CREDENTIAL, { conditional: true })
  @ApiProperty()
  mintedKey: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty()
  ip: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiPropertyOptional({ type: [String] })
  extraIps?: string[];

  @ApiProperty({ type: [NestedDto] })
  people: NestedDto[];
}

// A real class + real @ApiOkResponse decorator, so the interceptor reads the
// metadata @nestjs/swagger itself would put there in production.
@Controller('test')
class ScreenOnlyDto {
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER, { screenOnly: true })
  @ApiProperty()
  url: string;
}

class TestController {
  @Get('link')
  @ApiOkResponse({ type: ScreenOnlyDto })
  link() {
    return null;
  }

  @Get('one')
  @ApiOkResponse({ type: TestObjectDto })
  one() {
    return null;
  }

  @Get('many')
  @ApiOkResponse({ type: [TestObjectDto] })
  many() {
    return null;
  }

  @Get('unclassified')
  unclassified() {
    return null;
  }
}

// Mirrors the real iam.controller.ts route declaration exactly (see that file's
// `listGrants`) — used to prove the real-world fix, not a synthetic stand-in.
@Controller('iam-test')
class IamTestController {
  @Get('grants')
  @ApiResponse({ status: 200, type: [IamRoleBindingResponseDto] })
  grants() {
    return null;
  }
}

@Controller('request-test')
class RequestTestController {
  @Get('request')
  @ApiResponse({ status: 200, type: ActionRequestDto })
  request() {
    return null;
  }

  @Get('item')
  @ApiResponse({ status: 200, type: InboxItemDto })
  item() {
    return null;
  }
}

function context(
  handler: () => unknown,
  headerValue?: string,
): ExecutionContext {
  return {
    getType: () => 'http',
    getHandler: () => handler,
    switchToHttp: () => ({
      getRequest: () => ({
        headers:
          headerValue === undefined ? {} : { 'x-mask-mode': headerValue },
        user: { userId: 'user-1', iat: 1000 },
      }),
    }),
  } as unknown as ExecutionContext;
}

function contextWithHeaders(
  handler: () => unknown,
  headers: Record<string, string>,
): ExecutionContext {
  return {
    getType: () => 'http',
    getHandler: () => handler,
    switchToHttp: () => ({
      getRequest: () => ({
        headers,
        user: { userId: 'user-1', iat: 1000 },
      }),
    }),
  } as unknown as ExecutionContext;
}

const next = (body: unknown): CallHandler =>
  ({ handle: () => of(body) }) as CallHandler;

const config = { get: () => 'test-mask-salt-secret' } as any;

describe('MaskResponseInterceptor', () => {
  const interceptor = new MaskResponseInterceptor(
    new SensitivityRegistry(),
    config,
  );

  it('passes a route with no declared response DTO straight through while masking is off', async () => {
    const body = { owner: 'someone@example.org', ip: '49.13.132.151' };
    const out = await firstValueFrom(
      interceptor.intercept(
        context(TestController.prototype.unclassified, undefined),
        next(body),
      ),
    );
    expect(out).toBe(body);
  });

  it('masks emails and addresses of a route with no declared response DTO when masking is on', async () => {
    const body = {
      anything: 'goes',
      owner: 'someone@example.org',
      nodes: [{ ip: '49.13.132.151' }],
    };
    const out = (await firstValueFrom(
      interceptor.intercept(
        context(TestController.prototype.unclassified, 'on'),
        next(body),
      ),
    )) as any;
    expect(out.anything).toBe('goes');
    expect(out.owner).toMatch(/@example\.com$/);
    expect(out.nodes[0].ip).toMatch(/^203\.0\.113\./);
  });

  it('masks credential fields unconditionally, header off', async () => {
    const body = {
      id: 'i-1',
      secret: 'sk-real-value',
      kv: { PASSWORD: 'hunter2', TOKEN: 'abc123' },
      ip: '203.0.113.250', // already looks masked-shaped, but this is the *real* input value
      people: [{ email: 'real@customer.example', label: 'x' }],
    };
    const out = (await firstValueFrom(
      interceptor.intercept(context(TestController.prototype.one), next(body)),
    )) as typeof body;

    expect(out.id).toBe('i-1');
    expect(out.secret).toBe(CREDENTIAL_PLACEHOLDER);
    expect(out.kv).toEqual({
      PASSWORD: CREDENTIAL_PLACEHOLDER,
      TOKEN: CREDENTIAL_PLACEHOLDER,
    });
    // header off: network-identifier / tenant-identity pass through untouched
    expect(out.ip).toBe('203.0.113.250');
    expect(out.people[0].email).toBe('real@customer.example');
    expect(out.people[0].label).toBe('x');
  });

  it('a conditional credential field (e.g. a one-time key mint) shows the real value when the header is off', async () => {
    const body = { id: 'i-1', secret: 's', kv: {}, mintedKey: 'sk-real-mint' };
    const out = (await firstValueFrom(
      interceptor.intercept(context(TestController.prototype.one), next(body)),
    )) as typeof body;

    expect(out.mintedKey).toBe('sk-real-mint');
  });

  it('a conditional credential field masks with the opaque placeholder when the header is on, never a realistic fake', async () => {
    const body = { id: 'i-1', secret: 's', kv: {}, mintedKey: 'sk-real-mint' };
    const out = (await firstValueFrom(
      interceptor.intercept(
        context(TestController.prototype.one, 'on'),
        next(body),
      ),
    )) as typeof body;

    expect(out.mintedKey).toBe(CREDENTIAL_PLACEHOLDER);
  });

  it('also masks network-identifier and tenant-identity fields when the header says on', async () => {
    const body = {
      id: 'i-1',
      secret: 'sk-real-value',
      kv: { PASSWORD: 'hunter2' },
      ip: '198.51.100.7',
      extraIps: ['1.2.3.4', '5.6.7.8'],
      people: [{ email: 'real@customer.example', label: 'x' }],
    };
    const out = (await firstValueFrom(
      interceptor.intercept(
        context(TestController.prototype.one, 'on'),
        next(body),
      ),
    )) as typeof body;

    expect(out.secret).toBe(CREDENTIAL_PLACEHOLDER);
    expect(out.ip).not.toBe('198.51.100.7');
    expect(out.ip).toMatch(/^203\.0\.113\.\d{1,3}$/);
    expect(out.extraIps).toHaveLength(2);
    expect(out.extraIps![0]).not.toBe('1.2.3.4');
    expect(out.extraIps![0]).toMatch(/^203\.0\.113\.\d{1,3}$/);
    expect(out.people[0].email).not.toBe('real@customer.example');
    expect(out.people[0].email).toMatch(/^user-[0-9a-f]{8}@example\.com$/);
    expect(out.people[0].label).toBe('x'); // public sibling untouched
  });

  it('shows the places in the risks and the destination of a request as its sentence does', async () => {
    const said = {
      sentence: 'copy Shop — in project "Lab", on cluster "paris"',
      clause: 'in project "Lab", on cluster "paris"',
      risks: [
        {
          code: 'goes_elsewhere',
          message: 'It goes to project "Lab", on cluster "paris".',
          level: 'risk',
        },
      ],
      destination: { project: 'Lab', cluster: 'paris', sameAsOriginal: false },
    };
    for (const handler of [
      RequestTestController.prototype.request,
      RequestTestController.prototype.item,
    ]) {
      const out = await firstValueFrom(
        interceptor.intercept(context(handler, 'on'), next(said)),
      );
      expect(out).toEqual(said);
    }
  });

  it('is deterministic for the same session and the same real value', async () => {
    const body = { id: 'a', secret: 's', kv: {}, ip: '10.1.2.3', people: [] };
    const [a, b] = await Promise.all([
      firstValueFrom(
        interceptor.intercept(
          context(TestController.prototype.one, 'on'),
          next(body),
        ),
      ),
      firstValueFrom(
        interceptor.intercept(
          context(TestController.prototype.one, 'on'),
          next(body),
        ),
      ),
    ]);
    expect((a as { ip: string }).ip).toBe((b as { ip: string }).ip);
  });

  it('masks every element of an array-of-DTO route response', async () => {
    const body = [
      { id: 'a', secret: 's1', kv: {}, ip: '1.1.1.1', people: [] },
      { id: 'b', secret: 's2', kv: {}, ip: '2.2.2.2', people: [] },
    ];
    const out = (await firstValueFrom(
      interceptor.intercept(
        context(TestController.prototype.many, 'on'),
        next(body),
      ),
    )) as typeof body;

    expect(out).toHaveLength(2);
    expect(out[0].secret).toBe(CREDENTIAL_PLACEHOLDER);
    expect(out[1].secret).toBe(CREDENTIAL_PLACEHOLDER);
    expect(out[0].ip).not.toBe('1.1.1.1');
  });

  // Regression test for a real, live leak, not a hypothetical: GET /iam/grants and
  // /iam/principals had no @ApiResponse type at all, so this interceptor was a total
  // no-op on them and real emails reached the screen (and the Semantic Surface) even
  // with mask mode on. Fixed by declaring IamRoleBindingResponseDto/IamPrincipalResponseDto
  // on the real controller routes — this proves the fix using those real DTOs, not a
  // synthetic stand-in.
  it('masks IAM principal/grant refs now that the real routes declare a response type (regression, was a live leak)', async () => {
    const grantsBody = [
      {
        id: 'g1',
        principalType: 'user',
        principalRef: 'real.person@customer.example',
        role: 'admin',
        scopeType: 'global',
        scopeRef: null,
        selector: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const out = (await firstValueFrom(
      interceptor.intercept(
        context(IamTestController.prototype.grants, 'on'),
        next(grantsBody),
      ),
    )) as typeof grantsBody;

    expect(out[0].principalRef).not.toBe('real.person@customer.example');
    expect(out[0].role).toBe('admin'); // PUBLIC fields still pass through
  });

  // A tool call's own loopback request never carried x-mask-mode at all, so every tool
  // result reached the model unmasked regardless of the human's own screen-share
  // toggle. Proven here with the real header-minting function from actor-surface.ts,
  // not a hand-typed string a spoofed header could also produce — agentSurfaceOf()
  // only accepts a token minted by this same process.
  it('masks network-identifier/tenant-identity fields on a tool loopback call, even with x-mask-mode absent (regression, was a live leak on every tool result)', async () => {
    const body = {
      id: 'i-1',
      secret: 's',
      kv: {},
      ip: '203.0.113.9',
      people: [],
    };

    const out = (await firstValueFrom(
      interceptor.intercept(
        contextWithHeaders(TestController.prototype.one, {
          [AGENT_SURFACE_HEADER]: agentSurfaceHeader('mcp'),
        }),
        next(body),
      ),
    )) as typeof body;

    expect(out.ip).not.toBe('203.0.113.9');
  });

  it('does not force masking from an unrelated or forged agent-surface-shaped header', async () => {
    const body = {
      id: 'i-1',
      secret: 's',
      kv: {},
      ip: '203.0.113.9',
      people: [],
    };

    const out = (await firstValueFrom(
      interceptor.intercept(
        contextWithHeaders(TestController.prototype.one, {
          [AGENT_SURFACE_HEADER]: 'mcp.not-the-real-token',
        }),
        next(body),
      ),
    )) as typeof body;

    expect(out.ip).toBe('203.0.113.9'); // forged token: read as "no declaration", per actor-surface.ts's own fail-closed rule
  });

  describe('a field hidden only on a shared screen', () => {
    const body = { url: 'https://app.gojodigital.com/' };

    it('is masked while the browser toggle is on', async () => {
      const out = (await firstValueFrom(
        interceptor.intercept(
          context(TestController.prototype.link, 'on'),
          next(body),
        ),
      )) as typeof body;
      expect(out.url).not.toContain('gojodigital');
    });

    it('reaches an agent as it is, since the agent has to hand it back', async () => {
      const out = (await firstValueFrom(
        interceptor.intercept(
          contextWithHeaders(TestController.prototype.link, {
            [AGENT_SURFACE_HEADER]: agentSurfaceHeader('mcp'),
          }),
          next(body),
        ),
      )) as typeof body;
      expect(out.url).toBe('https://app.gojodigital.com/');
    });
  });

  it('leaves an untyped response as it is on an agent tool call', async () => {
    const body = { owner: 'someone@example.org' };
    const out = await firstValueFrom(
      interceptor.intercept(
        contextWithHeaders(TestController.prototype.unclassified, {
          [AGENT_SURFACE_HEADER]: agentSurfaceHeader('mcp'),
        }),
        next(body),
      ),
    );
    expect(out).toBe(body);
  });
});
