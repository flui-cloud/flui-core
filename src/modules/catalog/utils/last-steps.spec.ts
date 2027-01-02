import { CatalogPostInstallStep } from '../interfaces/catalog-manifest.interface';
import {
  DidNotStartError,
  LastStepFailedError,
  mayBeMissing,
  splitAtAddress,
  stoppedBy,
  whyStepFailed,
} from './last-steps';

const exec = (name: string, command = name): CatalogPostInstallStep => ({
  name,
  exec: { command: [command] },
});

describe('last steps of an install', () => {
  it('runs before the address what does not need it, and keeps the order', () => {
    const { before, after } = splitAtAddress([
      exec('admin'),
      exec('domain', 'set {{install.resolvedFqdn}}'),
      exec('theme'),
    ]);
    expect(before.map((s) => s.name)).toEqual(['admin']);
    expect(after.map((s) => s.name)).toEqual(['domain', 'theme']);
  });

  it('leaves for later what calls the app, signs in or names another address', () => {
    for (const step of [
      { name: 'call', http: { method: 'GET' as const, path: '/' } },
      exec('login', '{{oidc.clientId}}'),
      exec('office', '{{components.office.fqdn}}'),
    ]) {
      expect(splitAtAddress([step]).before).toEqual([]);
    }
  });

  it('only lets a sign-in or an optional feature be missing', () => {
    expect(mayBeMissing(exec('admin'))).toBe(false);
    expect(mayBeMissing(exec('login', '{{oidc.clientId}}'))).toBe(true);
    expect(mayBeMissing({ ...exec('office'), when: { option: 'x' } })).toBe(
      true,
    );
  });

  it('says where an install stopped only when it can go on', () => {
    expect(stoppedBy(new DidNotStartError('slow'))).toEqual({
      stoppedAt: 'start',
    });
    expect(stoppedBy(new LastStepFailedError('admin', 'no'))).toEqual({
      stoppedAt: 'step',
      step: 'admin',
      reason: 'no',
    });
    expect(stoppedBy(new Error('no room'))).toBeNull();
  });

  it('says what the step printed, and never the command', () => {
    const end = 'exec failed: command terminated with non-zero exit code: ';
    expect(
      whyStepFailed(new Error(`${end}exit code 1 — password too short`)),
    ).toBe('password too short');
    expect(
      whyStepFailed(
        new Error(
          `${end}error executing command [/bin/sh -c login --secret hunter2 — x], exit code 7`,
        ),
      ),
    ).toBe('It ended with code 7 and said nothing.');
    expect(whyStepFailed(new Error('read ECONNRESET'))).toBe('read ECONNRESET');
  });
});
