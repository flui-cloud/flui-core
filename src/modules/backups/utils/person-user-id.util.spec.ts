import { ForbiddenException } from '@nestjs/common';
import { SIGN_IN_FIRST, personUserIdOf } from './person-user-id.util';

const req = (user: unknown) => ({ user }) as never;

describe('personUserIdOf', () => {
  it('passes a person through', () => {
    const id = '6c0b8a52-7d1e-4f0a-9b8e-3a2d1c4b5e6f';
    expect(personUserIdOf(req({ id }))).toBe(id);
    expect(personUserIdOf(req({ userId: id }))).toBe(id);
  });

  it('tells the installation key to sign in first instead of reaching the database', () => {
    expect(() => personUserIdOf(req({ id: 'cli-bootstrap' }))).toThrow(
      new ForbiddenException(SIGN_IN_FIRST),
    );
  });
});
