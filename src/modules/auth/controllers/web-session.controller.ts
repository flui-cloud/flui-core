import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  NotImplementedException,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../decorators/public.decorator';
import { LoginDto } from '../dto/login.dto';
import {
  FinishSignInDto,
  SignInAddressDto,
  SignedInDto,
  SignedOutDto,
  StartSignInDto,
} from '../dto/web-session.dto';
import { LocalAuthService } from '../services/local-auth.service';
import { OidcBootstrapService } from '../services/oidc-bootstrap.service';
import { WsAuthService } from '../services/ws-auth.service';
import { JwtStrategy } from '../strategies/jwt.strategy';
import { clearFluiSessionCookie } from '../utils/session-cookie.util';
import {
  SIGN_IN_UNAVAILABLE_CODE,
  deviceOf,
  isDashboardOrigin,
  safeReturnPath,
  secretValue,
} from '../web-session/web-session.core';
import {
  clearSessionCookie,
  readSessionCookie,
  readSignInCookie,
  setSessionCookie,
  setSignInCookie,
} from '../web-session/web-session.cookies';
import { RequestWithWebSession } from '../web-session/web-session.middleware';
import { WebSessionService } from '../web-session/web-session.service';

const SIGN_IN_THROTTLE = { default: { ttl: 60000, limit: 20 } };

/**
 * How the dashboard signs a person in and out. The page never holds a token:
 * it is given an address to go to, and a cookie it cannot read.
 */
@ApiTags('auth')
@Controller('auth/web-session')
export class WebSessionController {
  constructor(
    private readonly sessions: WebSessionService,
    private readonly local: LocalAuthService,
    private readonly bootstrap: OidcBootstrapService,
    private readonly tokens: WsAuthService,
    private readonly people: JwtStrategy,
  ) {}

  @Post('start')
  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle(SIGN_IN_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start signing in to the dashboard at the identity provider',
  })
  @ApiOkResponse({ type: SignInAddressDto })
  async start(
    @Req() req: RequestWithWebSession,
    @Body() dto: StartSignInDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SignInAddressDto> {
    const origin = dashboardOf(req);
    const config = await this.bootstrap.getPublicOidcConfig();
    if (config.authMode !== 'oidc') {
      throw new NotImplementedException(
        'This installation signs in with email and password',
      );
    }
    if (!config.issuer || !config.clientId) throw notReady();
    const browser = readSignInCookie(req.headers.cookie) ?? secretValue();
    setSignInCookie(res, browser);
    return {
      url: await this.sessions.begin({
        issuer: config.issuer.replace(/\/+$/, ''),
        clientId: config.clientId,
        redirectUri: `${origin}/auth/callback`,
        returnTo: dto.returnTo,
        browser,
        switchAccount: dto.switchAccount,
      }),
    };
  }

  @Post('finish')
  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle(SIGN_IN_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Finish signing in with the identity provider's answer",
    description:
      'Only the browser the sign-in left from can bring the answer, once.',
  })
  @ApiOkResponse({ type: SignedInDto })
  async finish(
    @Req() req: RequestWithWebSession,
    @Body() dto: FinishSignInDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SignedInDto> {
    dashboardOf(req);
    const answer = await this.sessions.answer({
      state: dto.state,
      code: dto.code,
      browser: readSignInCookie(req.headers.cookie),
    });
    const person = await this.people.validate(
      await this.tokens.oidcPayload(answer.tokens.accessToken),
    );
    await this.replace(req, res, {
      userId: person.userId,
      clientId: answer.clientId,
      tokens: answer.tokens,
    });
    return { returnTo: answer.returnTo };
  }

  @Post('password')
  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign in with email and password (local accounts only)',
  })
  @ApiOkResponse({ type: SignedInDto })
  async password(
    @Req() req: RequestWithWebSession,
    @Body() dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SignedInDto> {
    dashboardOf(req);
    if (process.env.AUTH_MODE !== 'local') {
      throw new NotImplementedException(
        'This installation signs in at its identity provider',
      );
    }
    const user = await this.local.verify(dto);
    await this.replace(req, res, { userId: user.id });
    return { returnTo: safeReturnPath(undefined) };
  }

  /** Public: a browser whose session is already over still has to let go of it. */
  @Post('end')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign this browser out' })
  @ApiOkResponse({ type: SignedOutDto })
  async end(
    @Req() req: RequestWithWebSession,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SignedOutDto> {
    const origin = dashboardOf(req);
    await this.sessions.endBySecret(
      readSessionCookie(req.headers.cookie),
      'signed-out',
    );
    clearSessionCookie(res);
    clearFluiSessionCookie(res);
    const config = await this.bootstrap.getPublicOidcConfig();
    if (config.authMode !== 'oidc' || !config.issuer || !config.clientId) {
      return {};
    }
    const query = new URLSearchParams({
      client_id: config.clientId,
      post_logout_redirect_uri: `${origin}/login?loggedOut=true`,
    });
    return {
      url: `${config.issuer.replace(/\/+$/, '')}/oidc/v1/end_session?${query.toString()}`,
    };
  }

  /** A new value at every sign-in; the one this browser had stops working. */
  private async replace(
    req: RequestWithWebSession,
    res: Response,
    who: Pick<
      Parameters<WebSessionService['open']>[0],
      'userId' | 'clientId' | 'tokens'
    >,
  ): Promise<void> {
    await this.sessions.endBySecret(
      readSessionCookie(req.headers.cookie),
      'replaced',
    );
    const session = await this.sessions.open({
      ...who,
      device: deviceOf(req.headers['user-agent']),
    });
    clearFluiSessionCookie(res);
    setSessionCookie(res, session.secret, session.expiresAt);
  }
}

function dashboardOf(req: RequestWithWebSession): string {
  const { origin } = req.headers;
  if (!isDashboardOrigin(origin)) {
    throw new ForbiddenException('Only the dashboard signs people in');
  }
  return origin as string;
}

function notReady(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    statusCode: 503,
    code: SIGN_IN_UNAVAILABLE_CODE,
    message: 'Sign-in is still being set up. Try again in a moment.',
  });
}
