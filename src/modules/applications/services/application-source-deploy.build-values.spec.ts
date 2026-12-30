jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { load } from 'js-yaml';
import { ApplicationSourceDeployService } from './application-source-deploy.service';

const REACHED = new Error('went on');

function setup(onInstance = true) {
  const svc = Object.create(ApplicationSourceDeployService.prototype);
  Object.assign(svc, {
    logger: { log() {}, warn() {} },
    parseAndValidate: (text: string) => load(text),
    assertGitHubConnected: async () => undefined,
    buildsToInstanceRegistry: () => onInstance,
    repositoriesRepository: {
      findByUserIdAndFullName: async () => ({ id: 'r1' }),
    },
    findExistingApp: async () => {
      throw REACHED;
    },
    readCluster: async () => {
      throw REACHED;
    },
  });
  return svc;
}

const YAML = (build: string) => `apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: shop
build:
${build}
deploy:
  port: 3000
`;

const ESCAPES = YAML(`  dockerfile: ../../.docker/config.json`);
const SECRET = YAML('  args:\n    TOKEN: ${{ secrets.TOKEN }}');
const PLAIN = YAML('  args:\n    TOKEN: public');

describe('a manifest whose build would read more than its repository', () => {
  const check = (text: string, dto: object = {}) =>
    setup().installationChecks('u1', load(text), {
      clusterId: 'c1',
      repoFullName: 'acme/shop',
      ...dto,
    });

  it.each([ESCAPES, SECRET])(
    'is refused before anything is read',
    async (y) => {
      await expect(check(y)).rejects.toMatchObject({ status: 400 });
    },
  );

  it.each([ESCAPES, SECRET])(
    'is refused before anything is created',
    async (yaml) => {
      const deploy = (text: string) =>
        setup().prepareApplicationFromYaml(
          'u1',
          { yaml: text, clusterId: 'c1', repoFullName: 'acme/shop' },
          'a@example.test',
        );
      await expect(deploy(yaml)).rejects.toMatchObject({ status: 400 });
      await expect(deploy(PLAIN)).rejects.toBe(REACHED);
    },
  );

  it('is refused when GitHub could not hold an image of that name', async () => {
    const spaced = load(YAML('  context: My App'));
    const dto = { clusterId: 'c1', repoFullName: 'acme/shop' };
    await expect(
      setup(false).installationChecks('u1', spaced, dto),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      setup(true).installationChecks('u1', spaced, dto),
    ).rejects.toBe(REACHED);
  });

  it('goes on when the build is plain', async () => {
    await expect(check(PLAIN)).rejects.toBe(REACHED);
  });

  it.each([{ skipBuild: true }, { imageRef: 'ghcr.io/acme/shop:1' }])(
    'goes on when nothing is built: %j',
    async (dto) => {
      await expect(check(SECRET, dto)).rejects.toBe(REACHED);
    },
  );
});
