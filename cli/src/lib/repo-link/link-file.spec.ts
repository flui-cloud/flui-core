import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LinkFileError,
  ProfileSource,
  findLink,
  localProfiles,
  normaliseInstallation,
  parseLink,
  repoRoot,
  resolveProfile,
  validateLink,
  writeLink,
} from './link-file';

const LINK = {
  version: 1,
  default: 'production',
  environments: {
    production: { installation: 'https://api.flui.acme.eu', app: 'shop' },
    staging: { installation: 'https://api.staging.acme.eu/', app: 'shop' },
  },
};

function profiles(
  urls: Record<string, string | null>,
  active = 'default',
): ProfileSource {
  return {
    list: () => Object.keys(urls).sort((a, b) => a.localeCompare(b)),
    apiUrlOf: (p) => urls[p] ?? null,
    hasKey: () => true,
    active: () => active,
  };
}

describe('repo link file', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-link-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('is found by walking up from a nested folder', () => {
    mkdirSync(join(dir, '.git'));
    writeLink(dir, LINK as never, false);
    const nested = join(dir, 'packages', 'web', 'src');
    mkdirSync(nested, { recursive: true });

    const found = findLink(nested);

    expect(found?.root).toBe(dir);
    expect(found?.local).toBe(false);
    expect(found?.link.default).toBe('production');
    expect(repoRoot(nested)).toBe(dir);
  });

  it('prefers the local link when both exist', () => {
    writeLink(dir, LINK as never, false);
    writeLink(
      dir,
      {
        ...LINK,
        default: 'staging',
      } as never,
      true,
    );

    const found = findLink(dir);

    expect(found?.local).toBe(true);
    expect(found?.link.default).toBe('staging');
  });

  it('answers null outside a linked repository', () => {
    expect(findLink(dir)).toBeNull();
  });

  it('refuses a file that is not version 1, has no default or misses an app', () => {
    expect(() => parseLink(JSON.stringify({ ...LINK, version: 2 }))).toThrow(
      LinkFileError,
    );
    expect(() => parseLink(JSON.stringify({ ...LINK, default: 'qa' }))).toThrow(
      /default/,
    );
    expect(() =>
      parseLink(
        JSON.stringify({
          ...LINK,
          environments: { production: { installation: 'https://x.eu' } },
        }),
      ),
    ).toThrow(/app is missing/);
    expect(() =>
      parseLink(
        JSON.stringify({
          ...LINK,
          environments: { production: { installation: 'ftp://x', app: 'a' } },
        }),
      ),
    ).toThrow(/http/);
    expect(() => parseLink('{nope')).toThrow(/not valid JSON/);
  });

  it('keeps the answer about coding agents, and refuses one that is not true or false', () => {
    const base = {
      version: 1,
      default: 'production',
      environments: {
        production: { installation: 'https://api.flui.acme.eu', app: 'shop' },
      },
    };
    expect(validateLink({ ...base, agents: false }).agents).toBe(false);
    expect('agents' in validateLink(base)).toBe(false);
    expect(() => validateLink({ ...base, agents: 'yes' })).toThrow(
      '"agents" must be true or false',
    );
  });

  it('reports a broken link file found on the way up', () => {
    mkdirSync(join(dir, '.flui'));
    writeFileSync(join(dir, '.flui', 'link.json'), '{"version":1}');
    expect(() => findLink(dir)).toThrow(LinkFileError);
  });

  it('normalises the trailing slash and the API suffix', () => {
    expect(normaliseInstallation('https://API.acme.eu/api/v1/')).toBe(
      'https://api.acme.eu',
    );
    expect(normaliseInstallation('http://localhost:3000/api/v1')).toBe(
      'http://localhost:3000',
    );
    expect(normaliseInstallation('https://acme.eu/flui/')).toBe(
      'https://acme.eu/flui',
    );
  });
});

describe('resolveProfile', () => {
  const entry = LINK.environments.staging;

  it('finds the profile whose API URL is the installation', () => {
    const r = resolveProfile(
      'staging',
      entry,
      profiles({
        default: 'https://api.flui.acme.eu/api/v1',
        stg: 'https://api.staging.acme.eu/api/v1',
      }),
    );
    expect(r).toEqual(
      expect.objectContaining({
        status: 'found',
        profile: 'stg',
        apiUrl: 'https://api.staging.acme.eu/api/v1',
        pinned: false,
      }),
    );
  });

  it('prefers the active profile, then one named after the environment', () => {
    const urls = {
      'role-viewer': 'https://api.staging.acme.eu/api/v1',
      staging: 'https://api.staging.acme.eu/api/v1',
      ops: 'https://api.staging.acme.eu/api/v1',
    };
    const byName = resolveProfile('staging', entry, profiles(urls));
    expect(byName.status === 'found' && byName.profile).toBe('staging');
    expect(byName.status === 'found' && byName.alternatives).toEqual([
      'ops',
      'role-viewer',
    ]);

    const active = resolveProfile('staging', entry, profiles(urls, 'ops'));
    expect(active.status === 'found' && active.profile).toBe('ops');
  });

  it('uses a pinned profile only when it points at the same installation', () => {
    const urls = {
      mine: 'https://api.staging.acme.eu/api/v1',
      default: 'https://api.flui.acme.eu/api/v1',
    };
    const pinned = resolveProfile(
      'staging',
      { ...entry, profile: 'mine' },
      profiles(urls),
    );
    expect(pinned.status === 'found' && pinned.pinned).toBe(true);

    const elsewhere = resolveProfile(
      'staging',
      { ...entry, profile: 'default' },
      profiles(urls),
    );
    expect(elsewhere).toEqual({
      status: 'unresolved',
      problem: expect.stringContaining('not https://api.staging.acme.eu'),
      fix: 'flui link --profile staging=mine',
    });
  });

  it('gives the commands that create a missing profile', () => {
    const r = resolveProfile(
      'staging',
      entry,
      profiles({ staging: 'https://other.example/api/v1' }),
    );
    expect(r).toEqual({
      status: 'unresolved',
      problem:
        'No profile on this machine points at https://api.staging.acme.eu.',
      fix:
        'flui context create staging-flui && ' +
        'FLUI_PROFILE=staging-flui flui config set api-url https://api.staging.acme.eu/api/v1 && ' +
        'flui auth login --profile staging-flui',
    });
  });
});

describe('an address and a key given to the command', () => {
  const before = { ...process.env };
  afterEach(() => {
    process.env = { ...before };
  });

  it('answer for the active profile, and only together', () => {
    process.env.FLUI_PROFILE = 'given-only-here';
    process.env.FLUI_API_URL = 'https://api.staging.acme.eu/api/v1';
    delete process.env.FLUI_API_KEY;
    expect(localProfiles.list()).not.toContain('given-only-here');
    expect(localProfiles.apiUrlOf('given-only-here')).toBeNull();

    process.env.FLUI_API_KEY = 'a-key';
    expect(
      resolveProfile('staging', LINK.environments.staging, localProfiles),
    ).toMatchObject({
      status: 'found',
      profile: 'given-only-here',
      apiUrl: 'https://api.staging.acme.eu/api/v1',
    });
    expect(
      resolveProfile(
        'other',
        { installation: 'https://api.elsewhere.eu', app: 'shop' },
        localProfiles,
      ).status,
    ).toBe('unresolved');
  });
});
