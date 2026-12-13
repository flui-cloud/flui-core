import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DeployLinkIo,
  DeployedApp,
  deployLinkLines,
  linkAfterDeploy,
  suggestEnvironmentName,
} from './deploy-link';
import { RepoLink } from './link-file';
import { writeLinkFile } from './link-setup';

const PROD = 'https://api.flui.acme.eu';
const STG = 'https://api.staging.acme.eu';

describe('the link a deploy records', () => {
  let root: string;
  let asked: string[];
  let prepared: number;

  const app = (over: Partial<DeployedApp> = {}): DeployedApp => ({
    manifest: join(root, 'flui.yaml'),
    apiUrl: `${PROD}/api/v1`,
    profile: 'default',
    app: 'shop',
    cluster: 'main',
    ...over,
  });

  const io = (
    over: Partial<DeployLinkIo> & { name?: string; agents?: boolean } = {},
  ): DeployLinkIo => ({
    interactive: false,
    askName: async (suggested) => {
      asked.push(`name:${suggested}`);
      return over.name ?? suggested ?? '';
    },
    askAgents: async () => {
      asked.push('agents');
      return over.agents ?? true;
    },
    writeLink: writeLinkFile,
    prepareAgents: async (dir, link, local) => {
      prepared++;
      return { outcomes: writeLinkFile(dir, link, local) };
    },
    ...over,
  });

  const read = (file: string): RepoLink =>
    JSON.parse(readFileSync(join(root, '.flui', file), 'utf8'));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'flui-deploy-link-'));
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, 'flui.yaml'), 'kind: Application\n');
    asked = [];
    prepared = 0;
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('creates a link that stays on this machine, named production, without asking when there is no terminal', async () => {
    const result = await linkAfterDeploy(app(), io());

    expect(result).toEqual(
      expect.objectContaining({
        status: 'linked',
        change: 'created',
        environment: 'production',
        local: true,
        agents: 'not-asked',
      }),
    );
    expect(read('link.local.json')).toEqual({
      version: 1,
      default: 'production',
      environments: {
        production: { installation: PROD, app: 'shop', cluster: 'main' },
      },
    });
    expect(existsSync(join(root, '.flui', 'link.json'))).toBe(false);
    expect(readFileSync(join(root, '.flui', '.gitignore'), 'utf8')).toContain(
      'link.local.json',
    );
    expect(asked).toEqual([]);
    expect(prepared).toBe(0);
    expect(deployLinkLines(result)).toEqual([
      `Linked this repository to Flui: production → ${PROD} · app shop · cluster main (.flui/link.local.json, kept out of git)`,
      'Run flui link to let coding agents in this repository use Flui.',
    ]);
  });

  it('asks the name and once about coding agents in a terminal, and remembers the answer', async () => {
    const first = await linkAfterDeploy(
      app(),
      io({ interactive: true, name: 'prod' }),
    );
    expect(first).toEqual(
      expect.objectContaining({ environment: 'prod', agents: 'prepared' }),
    );
    expect(asked).toEqual(['name:production', 'agents']);
    expect(read('link.local.json').agents).toBe(true);
    expect(prepared).toBe(1);

    asked = [];
    const second = await linkAfterDeploy(
      app({ apiUrl: STG, profile: 'staging' }),
      io({ interactive: true }),
    );
    expect(asked).toEqual(['name:staging']);
    expect(second).toEqual(
      expect.objectContaining({
        change: 'added',
        environment: 'staging',
        agents: 'refreshed',
      }),
    );
    expect(Object.keys(read('link.local.json').environments)).toEqual([
      'prod',
      'staging',
    ]);
    expect(prepared).toBe(2);
  });

  it('keeps a no about coding agents and only writes the link afterwards', async () => {
    await linkAfterDeploy(app(), io({ interactive: true, agents: false }));
    expect(read('link.local.json').agents).toBe(false);
    asked = [];
    const result = await linkAfterDeploy(
      app({ cluster: 'edge' }),
      io({ interactive: true }),
    );
    expect(asked).toEqual([]);
    expect(result).toEqual(
      expect.objectContaining({ change: 'updated', agents: 'declined' }),
    );
    expect(prepared).toBe(0);
  });

  it('changes nothing when the installation already points at this app and cluster', async () => {
    await linkAfterDeploy(app(), io());
    const result = await linkAfterDeploy(app(), io({ interactive: true }));
    expect(result).toEqual({ status: 'current', environment: 'production' });
    expect(asked).toEqual([]);
  });

  it('updates a shared link in place and keeps its pinned profile', async () => {
    writeLinkFile(
      root,
      {
        version: 1,
        default: 'production',
        environments: {
          production: { installation: PROD, app: 'old', profile: 'work' },
        },
      },
      false,
    );
    const result = await linkAfterDeploy(app(), io());
    expect(result).toEqual(
      expect.objectContaining({ change: 'updated', local: false }),
    );
    expect(read('link.json').environments.production).toEqual({
      installation: PROD,
      app: 'shop',
      profile: 'work',
      cluster: 'main',
    });
    expect(existsSync(join(root, '.flui', 'link.local.json'))).toBe(false);
  });

  it('gives the command instead of guessing a name it cannot pick without a terminal', async () => {
    writeLinkFile(
      root,
      {
        version: 1,
        default: 'production',
        environments: {
          production: { installation: PROD, app: 'shop' },
          staging: { installation: 'https://api.qa.acme.eu', app: 'shop' },
        },
      },
      true,
    );
    const result = await linkAfterDeploy(
      app({ apiUrl: STG, profile: 'default' }),
      io(),
    );
    expect(result).toEqual({
      status: 'skipped',
      hint: `This installation is not in the repository's link yet. Name its environment with: flui link --env <name>=${STG}:shop`,
    });
  });

  it('leaves a manifest below the repository root and a folder outside git alone', async () => {
    mkdirSync(join(root, 'apps', 'api'), { recursive: true });
    const below = await linkAfterDeploy(
      app({ manifest: join(root, 'apps', 'api', 'flui.yaml') }),
      io(),
    );
    expect(below.status).toBe('skipped');
    expect(deployLinkLines(below)[0]).toContain('below the repository root');

    rmSync(join(root, '.git'), { recursive: true });
    expect(await linkAfterDeploy(app(), io())).toEqual({ status: 'skipped' });
    expect(existsSync(join(root, '.flui'))).toBe(false);
  });

  it('suggests production first, then the profile, then staging', () => {
    const link: RepoLink = {
      version: 1,
      default: 'production',
      environments: { production: { installation: PROD, app: 'shop' } },
    };
    expect(suggestEnvironmentName(null, 'work')).toBe('production');
    expect(suggestEnvironmentName(link, 'eu-staging')).toBe('eu-staging');
    expect(suggestEnvironmentName(link, 'default')).toBe('staging');
    expect(
      suggestEnvironmentName(
        {
          ...link,
          environments: {
            ...link.environments,
            staging: { installation: STG, app: 'shop' },
          },
        },
        'default',
      ),
    ).toBeNull();
  });
});
