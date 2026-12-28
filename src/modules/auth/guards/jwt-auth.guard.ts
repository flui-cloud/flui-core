import { ExecutionContext, Injectable } from '@nestjs/common';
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
import { setCurrentActor } from '../utils/actor-context';
import { actorFromRequest, actorOf } from '../utils/actor.util';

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
    const optional = this.reflector.getAllAndOverride<boolean>(
      IS_OPTIONAL_AUTH_KEY,
      [context.getHandler(), context.getClass()],
    );
    // Marked on the request because the strategies read the cookie again when
    // the header holds no Bearer token.
    if (optional) request[IGNORE_SESSION_COOKIE] = true;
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
      return true;
    }

    // JWT strategy selected at runtime based on AUTH_MODE
    const strategy = process.env.AUTH_MODE === 'local' ? 'local-jwt' : 'jwt';
    const allowed = (await AuthGuard(strategy).prototype.canActivate.call(
      this,
      context,
    )) as boolean;
    if (allowed) setCurrentActor(actorFromRequest(request));
    return allowed;
  }
}
