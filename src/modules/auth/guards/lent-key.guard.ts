import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ApiKeyService } from '../services/api-key.service';
import { keyIdOf } from '../utils/actor.util';

export const LENT_KEY_CODE = 'KEY_ENDS_WITH_WHAT_IT_IS_FOR';

/**
 * The key of a Workspace or of an Operator opens nothing once that stops. One
 * made with it would go on, so it makes none, and changes none but itself.
 */
@Injectable()
export class LentKeyGuard implements CanActivate {
  constructor(private readonly keys: ApiKeyService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context
      .switchToHttp()
      .getRequest<{ params?: { id?: string } }>();
    const keyId = keyIdOf(req);
    if (!keyId || req.params?.id === keyId) return true;
    if (!(await this.keys.isLent(keyId))) return true;
    throw new ForbiddenException({
      statusCode: 403,
      code: LENT_KEY_CODE,
      message:
        'This key belongs to a Workspace or an Operator and stops with it, so it cannot make, change or revoke another key. Do that yourself in Settings.',
    });
  }
}
