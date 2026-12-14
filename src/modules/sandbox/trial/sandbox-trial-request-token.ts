import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';

const MIN_TOKEN_LENGTH = 32;

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function requestTokenHash(raw: string | undefined): string | null {
  const token = raw?.trim() ?? '';
  return token.length >= MIN_TOKEN_LENGTH
    ? digest(token).toString('hex')
    : null;
}

export function assertRequestToken(
  expectedHash: string | null,
  authorization: string | undefined,
): void {
  if (!expectedHash) {
    throw new NotFoundException();
  }
  const presented = /^Bearer\s+(\S+)$/i.exec(authorization?.trim() ?? '')?.[1];
  const expected = Buffer.from(expectedHash, 'hex');
  if (!presented || !timingSafeEqual(digest(presented), expected)) {
    throw new UnauthorizedException({
      code: 'TRIAL_REQUEST_TOKEN_INVALID',
      message: 'This token does not open trial requests on this demo.',
    });
  }
}
