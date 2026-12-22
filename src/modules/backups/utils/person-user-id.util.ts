import { ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';

export const SIGN_IN_FIRST =
  'Backups belong to a person, and this request came with the installation key flui env create sets up, which is not one. Sign in with flui auth login, then try again.';

const NOBODY = '00000000-0000-0000-0000-000000000000';

/**
 * The person backups are recorded against. A service credential authenticates
 * as a declared name with no users row; passed on, it reached the database as
 * a uuid that is not one, and the caller read a query error instead of what to
 * do.
 */
export function personUserIdOf(req: Request): string {
  const u = req.user as { userId?: string; id?: string } | undefined;
  const id = u?.id ?? u?.userId;
  if (!id) return NOBODY;
  const person = ownerUserIdFor(id);
  if (!person) throw new ForbiddenException(SIGN_IN_FIRST);
  return person;
}
