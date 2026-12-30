import { SetMetadata } from '@nestjs/common';

export const IS_OPTIONAL_AUTH_KEY = 'isOptionalAuth';
/**
 * A credential in `Authorization`, when one is sent, is validated as anywhere
 * else; a request with none reaches the handler without a user, which decides
 * what that means. The Flui session cookie is not a credential here: these
 * routes answer for another host, whose application receives its cookies too.
 */
export const OptionalAuth = () => SetMetadata(IS_OPTIONAL_AUTH_KEY, true);
