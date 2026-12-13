import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '../api-client';
import { FoundLink, ProfileSource, RepoLink, findLink } from './link-file';
import { InstallationApi } from './installation';
import { CheckDeps, checkLink } from './link-check';
import {
  applyLink,
  buildLink,
  fetchSkill,
  parseEnvFlag,
  parseProfileFlag,
  reachAll,
  recordClusters,
  unlinkRepo,
} from './link-setup';
import { linkedAppTarget, useLinkedEnvironment } from './linked-env';

const PROD = 'https://api.flui.acme.eu';
const STG = 'https://api.staging.acme.eu';

const LINK: RepoLink = {
  version: 1,
  default: 'production',
  environments: {
    production: { installation: PROD, app: 'shop' },
    staging: { installation: STG, app: 'shop' },
  },
};

function profiles(urls: Record<string, string>): ProfileSource {
  return {
    list: () => Object.keys(urls),
    apiUrlOf: (p) => urls[p] ?? null,
    hasKey: () => true,
    active: () => 'default',
  };
}

function fakeApi(opts: {
  refuse?: boolean;
  clusters?: Array<{ id: string; name: string; apps: string[] }>;
}): InstallationApi {
  const clusters = opts.clusters ?? [
    { id: 'c1', name: 'main', apps: ['shop'] },
  ];
  return {
    me: async () => {
      if (opts.refuse) throw new ApiError('Invalid or revoked API key', 401);
      return {};
    },
    clusters: async () => clusters.map(({ id, name }) => ({ id, name })),
    apps: async (id) =>
      (clusters.find((c) => c.id === id)?.apps ?? []).map((name) => ({
        name,
        slug: name,
      })),
    agentSkill: async () => ({
      version: '1.6.0',
      content: '---\nname: flui\n---\n# Working with Flui\n',
    }),
  };
}

describe('flui link flags', () => {
  it('reads name=url[:app], with or without a port', () => {
    expect(parseEnvFlag('production=https://api.flui.acme.eu:shop')).toEqual({
      name: 'production',
      installation: PROD,
      app: 'shop',
    });
    expect(parseEnvFlag('dev=http://localhost:3000/api/v1')).toEqual({
      name: 'dev',
      installation: 'http://localhost:3000',
      app: undefined,
    });
    expect(parseEnvFlag('dev=http://localhost:3000:web')).toEqual({
      name: 'dev',
      installation: 'http://localhost:3000',
      app: 'web',
    });
    expect(() => parseEnvFlag('https://x.eu')).toThrow(/name=url/);
    expect(parseProfileFlag('staging=staging-agent')).toEqual({
      environment: 'staging',
      profile: 'staging-agent',
    });
  });

  it('merges new environments into an existing link and pins profiles', () => {
    const link = buildLink(
      LINK,
      [{ name: 'staging', installation: STG }],
      [{ environment: 'staging', profile: 'staging-agent' }],
    );
    expect(link.default).toBe('production');
    expect(link.environments.staging).toEqual({
      installation: STG,
      app: 'shop',
      profile: 'staging-agent',
    });
    expect(() =>
      buildLink(null, [{ name: 'p', installation: PROD }], []),
    ).toThrow(/names no application/);
    expect(() =>
      buildLink(LINK, [], [{ environment: 'qa', profile: 'x' }]),
    ).toThrow(/not a linked environment/);
  });
});

describe('flui link --check', () => {
  const deps = (over: Partial<CheckDeps> = {}): CheckDeps => ({
    profiles: profiles({ default: `${PROD}/api/v1` }),
    readKey: async () => ({ ok: true, key: 'k' }),
    connect: () => fakeApi({}),
    ...over,
  });

  it('passes an environment whose profile, key and app all answer', async () => {
    const [production] = await checkLink(LINK, deps());
    expect(production.ok).toBe(true);
    expect(production.steps.map((s) => [s.label, s.ok])).toEqual([
      ['link valid', true],
      ['profile found', true],
      ['key accepted', true],
      ['app exists', true],
    ]);
  });

  it('names the fix for each gap', async () => {
    const [, staging] = await checkLink(LINK, deps());
    expect(staging.ok).toBe(false);
    expect(staging.steps[1].fix).toContain('flui context create staging');

    const [refused] = await checkLink(
      LINK,
      deps({ connect: () => fakeApi({ refuse: true }) }),
    );
    expect(refused.steps[2]).toEqual(
      expect.objectContaining({
        ok: false,
        fix: 'flui auth login --profile default',
      }),
    );

    const [missing] = await checkLink(
      LINK,
      deps({ connect: () => fakeApi({ clusters: [] }) }),
    );
    expect(missing.steps[3]).toEqual(
      expect.objectContaining({
        label: 'app exists',
        ok: false,
        fix: `flui app list --env production, then flui link --env production=${PROD}:<app>`,
      }),
    );

    const [locked] = await checkLink(
      LINK,
      deps({
        readKey: async () => ({
          ok: false,
          problem: 'The vault is locked',
          fix: 'flui vault unlock',
        }),
      }),
    );
    expect(locked.steps[2]).toEqual(
      expect.objectContaining({ ok: false, fix: 'flui vault unlock' }),
    );
  });

  it('records the cluster of an app when the installation has several, and fetches the skill', async () => {
    const link = buildLink(LINK, [], []);
    const reach = await reachAll(
      link,
      deps({
        connect: () =>
          fakeApi({
            clusters: [
              { id: 'c1', name: 'control', apps: [] },
              { id: 'c2', name: 'workload-eu', apps: ['shop'] },
            ],
          }),
      }),
    );
    const notes = await recordClusters(link, reach);
    expect(notes).toEqual([]);
    expect(link.environments.production.cluster).toBe('workload-eu');
    expect(link.environments.staging.cluster).toBeUndefined();
    await expect(fetchSkill(link, reach)).resolves.toEqual({
      ok: true,
      content: expect.stringContaining('# Working with Flui'),
    });

    const unreachable = await reachAll({ ...link, default: 'staging' }, deps());
    const skill = await fetchSkill(
      { ...link, default: 'staging' },
      unreachable,
    );
    expect(skill.ok).toBe(false);
  });
});

describe('flui link and flui unlink on disk', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'flui-repo-'));
    mkdirSync(join(root, '.git'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('writes everything once, changes nothing on a second run, and unlink restores the repository', () => {
    writeFileSync(join(root, 'README.md'), '# shop\n');
    writeFileSync(
      join(root, '.mcp.json'),
      JSON.stringify({ mcpServers: { other: { command: 'x' } } }),
    );
    mkdirSync(join(root, '.cursor'));
    const options = {
      local: false,
      agents: ['cursor' as const],
      skill: '# skill',
    };

    const first = applyLink(root, LINK, options);
    expect(first.filter((o) => o.action === 'skipped')).toEqual([]);
    expect(findLink(root)?.link).toEqual(LINK);
    expect(
      JSON.parse(readFileSync(join(root, '.cursor', 'mcp.json'), 'utf8'))
        .mcpServers.flui,
    ).toEqual({
      command: 'flui',
      args: ['mcp'],
    });

    const second = applyLink(root, LINK, options);
    expect(second.every((o) => o.action === 'unchanged')).toBe(true);

    unlinkRepo(root);
    expect(readdirSync(root).sort((a, b) => a.localeCompare(b))).toEqual([
      '.git',
      '.mcp.json',
      'README.md',
    ]);
    expect(JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'))).toEqual({
      mcpServers: { other: { command: 'x' } },
    });
  });

  it('keeps a local link out of git', () => {
    applyLink(root, LINK, { local: true, agents: [], skill: '# skill' });
    expect(existsSync(join(root, '.flui', 'link.local.json'))).toBe(true);
    expect(readFileSync(join(root, '.flui', '.gitignore'), 'utf8')).toBe(
      'link.local.json\n',
    );
    unlinkRepo(root);
    expect(existsSync(join(root, '.flui'))).toBe(false);
  });

  it('moves a local link to the shared file when it is shared', () => {
    applyLink(root, LINK, { local: true, agents: [], skill: null });
    applyLink(root, LINK, { local: false, agents: [], skill: null });
    expect(existsSync(join(root, '.flui', 'link.local.json'))).toBe(false);
    expect(existsSync(join(root, '.flui', 'link.json'))).toBe(true);
    expect(findLink(root)?.local).toBe(false);
  });

  it('keeps the answer about coding agents when the link is rebuilt', () => {
    const link = buildLink({ ...LINK, agents: false }, [], []);
    expect(link.agents).toBe(false);
  });
});

describe('--env in app commands', () => {
  const found: FoundLink = {
    root: '/repo',
    file: '/repo/.flui/link.json',
    local: false,
    link: LINK,
  };
  const urls = profiles({ default: `${PROD}/api/v1`, stg: `${STG}/api/v1` });

  it('switches to the profile, app and cluster of the named environment', async () => {
    const env: NodeJS.ProcessEnv = {};
    const opened: string[] = [];
    const target = await useLinkedEnvironment(
      { env: 'staging' },
      {
        find: () => found,
        profiles: urls,
        env,
        openKey: async (p) => void opened.push(p),
      },
    );
    expect(target).toEqual({
      app: 'shop',
      cluster: undefined,
      environment: 'staging',
      profile: 'stg',
    });
    expect(env.FLUI_PROFILE).toBe('stg');
    expect(opened).toEqual(['stg']);
  });

  it('applies the default environment in a linked repository, unless FLUI_PROFILE says otherwise', async () => {
    const env: NodeJS.ProcessEnv = {};
    const linked = await linkedAppTarget(
      {},
      {
        find: () => found,
        profiles: urls,
        env,
        openKey: async () => undefined,
      },
    );
    expect(linked.app).toBe('shop');
    expect(env.FLUI_PROFILE).toBe('default');

    const pinned: NodeJS.ProcessEnv = { FLUI_PROFILE: 'mine' };
    const today = await useLinkedEnvironment(
      { app: 'other' },
      {
        find: () => found,
        profiles: urls,
        env: pinned,
        openKey: async () => undefined,
      },
    );
    expect(today).toEqual({ app: 'other', cluster: undefined });
    expect(pinned.FLUI_PROFILE).toBe('mine');
  });

  it('behaves as today outside a linked repository, and refuses --env there', async () => {
    const env: NodeJS.ProcessEnv = {};
    await expect(
      useLinkedEnvironment({ app: 'api' }, { find: () => null, env }),
    ).resolves.toEqual({
      app: 'api',
      cluster: undefined,
    });
    expect(env.FLUI_PROFILE).toBeUndefined();
    await expect(
      useLinkedEnvironment({ env: 'staging' }, { find: () => null, env }),
    ).rejects.toThrow(/flui link/);
    await expect(
      linkedAppTarget({}, { find: () => null, env }),
    ).rejects.toThrow(/Name an application/);
  });

  it('refuses an unknown environment or one without a profile, with the fix', async () => {
    const env: NodeJS.ProcessEnv = {};
    await expect(
      useLinkedEnvironment(
        { env: 'qa' },
        { find: () => found, profiles: urls, env },
      ),
    ).rejects.toThrow(/Linked: production, staging/);
    await expect(
      useLinkedEnvironment(
        { env: 'staging' },
        { find: () => found, profiles: profiles({}), env },
      ),
    ).rejects.toThrow(/Fix: flui context create staging/);
    expect(env.FLUI_PROFILE).toBeUndefined();
  });
});
