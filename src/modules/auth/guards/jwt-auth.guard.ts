import {
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { IS_OPTIONAL_AUTH_KEY } from '../decorators/optional-auth.decorator';
import {
  CURRENT_API_KEY_ID,
  ApiKeyStrategy,
} from '../strategies/api-key.strategy';
import {
  extractJwtFromFluiSessionCookie,
  IGNORE_SESSION_COOKIE,
} from '../utils/cookie-extractor.util';
import { setCurrentActor, setCurrentUserId } from '../utils/actor-context';
import { actorFromRequest, actorOf } from '../utils/actor.util';
import {
  DELEGATED_COMMAND,
  RequestWithCommand,
} from '../../action-cycle/commands/delegated-command';
import { isUuid } from '../../action-cycle/commands/command.core';
import {
  RequestWithWebSession,
  WEB_SESSION,
} from '../web-session/web-session.middleware';
import {
  SESSION_ENDED_CODE,
  SIGN_IN_UNAVAILABLE_CODE,
} from '../web-session/web-session.core';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(
    private readonly reflector: Reflector,
    private readonly apiKeyStrategy: ApiKeyStrategy,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const command = (request as RequestWithCommand)[DELEGATED_COMMAND];
    if (command) {
      // Resolved from the database a moment ago by the command executor, for
      // somebody whose own connection is gone.
      request.user = command.user;
      if (isUuid(command.actor.keyId)) {
        request[CURRENT_API_KEY_ID] = command.actor.keyId;
      }
      setCurrentActor(command.actor);
      return true;
    }
    const optional = this.reflector.getAllAndOverride<boolean>(
      IS_OPTIONAL_AUTH_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (optional) {
      // Marked on the request because the strategies read the cookie again when
      // the header holds no Bearer token.
      request[IGNORE_SESSION_COOKIE] = true;
      // This one was written from the dashboard's cookie, which is ignored too.
      if (request[WEB_SESSION]) delete request.headers.authorization;
    }
    const authHeader: string = request.headers['authorization'] || '';
    // A sandbox guest is handed its credential as a cookie, because the claim
    // that creates it is a page navigation, not an XHR that could set a header.
    const token =
      authHeader.replace(/^Bearer\s+/i, '') ||
      extractJwtFromFluiSessionCookie(request) ||
      '';

    if (!token && optional) return true;

    // API key M2M — valid for both local and OIDC modes
    if (token.startsWith('flui_')) {
      const { user, keyId } =
        await this.apiKeyStrategy.validateWithRecord(token);
      request.user = user;
      // On the request, never on the principal: see CURRENT_API_KEY_ID.
      request[CURRENT_API_KEY_ID] = keyId;
      // The one point where both halves of the answer are in hand. Everything
      // downstream that has to say "a person, or something acting for them"
      // reads it from here rather than deriving it again.
      setCurrentActor(actorOf(user, keyId));
      setCurrentUserId(user.userId);
      return true;
    }

    if (!token) refuseDeadSession(request);

    // JWT strategy selected at runtime based on AUTH_MODE
    const strategy = process.env.AUTH_MODE === 'local' ? 'local-jwt' : 'jwt';
    const allowed = (await AuthGuard(strategy).prototype.canActivate.call(
      this,
      context,
    )) as boolean;
    if (allowed) {
      setCurrentActor(actorFromRequest(request));
      setCurrentUserId(request.user?.userId);
    }
    return allowed;
  }
}

/** Says why a cookie signed nobody in, so the dashboard asks for the right thing. */
function refuseDeadSession(request: RequestWithWebSession): void {
  const state = request[WEB_SESSION]?.state;
  if (state === 'ended') {
    throw new UnauthorizedException({
      statusCode: 401,
      code: SESSION_ENDED_CODE,
      message: 'Your session has ended. Sign in again.',
    });
  }
  if (state === 'unavailable') {
    throw new ServiceUnavailableException({
      statusCode: 503,
      code: SIGN_IN_UNAVAILABLE_CODE,
      message: 'The sign-in service does not answer. Try again in a moment.',
    });
  }
}
