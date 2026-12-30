import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import {
  composeGhcrImageRef,
  imageOfBuild,
} from '../../applications/utils/image-ref.util';
import { isOwnFluiImageRef } from '../../flui-registry/registry-image';
import {
  PreviewReport,
  PreviewWorkflowParams,
  isPreviewPackageOf,
  previewPackageOf,
  previewReportToken,
  previewWorkflow,
  previewWorkflowFileName,
} from './preview-workflow.core';

jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import {
  fluiWorkflowFileName,
  isFluiWorkflowRun,
} from '../../repositories/services/github-workflow.service';

const APP = '3f6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b31';
const STACK = '11111111-1111-4111-8111-111111111111';
const COMMIT = 'a'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;

const params: PreviewWorkflowParams = {
  appSlug: 'shop-web',
  applicationId: APP,
  stackId: STACK,
  repositoryId: '4242',
  reportUrl: 'https://api.example.test/api/v1/webhooks/github-previews',
  imageName: `ghcr.io/acme/${previewPackageOf('shop', APP)}`,
  registryHost: null,
  dockerfile: 'Dockerfile',
  context: '.',
  automatic: true,
  reports: true,
};
const VARIANTS: [string, PreviewWorkflowParams][] = [
  ['on GitHub, for every pull request', params],
  ['only when asked', { ...params, automatic: false }],
  ['without reports', { ...params, reports: false }],
  [
    'of a monorepo, on the registry of Flui',
    {
      ...params,
      subPath: 'apps/web',
      context: 'apps/web',
      dockerfile: 'docker/web.Dockerfile',
      buildArgs: { NODE_ENV: 'production' },
      registryHost: 'registry.example.test',
      imageName: `registry.example.test/apps/${APP}-previews`,
    },
  ],
];

interface Step {
  id?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string | boolean>;
}
const stepsOf = (body: string): Step[] =>
  (load(body) as { jobs: { build: { steps: Step[] } } }).jobs.build.steps;
const uses = (body: string, action: string) =>
  stepsOf(body).find((s) => s.uses?.startsWith(`${action}@`))!;

const runScript = (script: string, env: Record<string, string>) =>
  execFileSync(
    'bash',
    [
      '-c',
      `curl() { printf '%s\\n' "$@"; }\nGITHUB_OUTPUT=/dev/stdout\n${script}`,
    ],
    { env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8' },
  );

describe.each(VARIANTS)('the preview workflow %s', (_, given) => {
  const body = previewWorkflow(given);
  const document = load(body) as {
    on: Record<string, unknown>;
    permissions: object;
    jobs: Record<string, { if: string; permissions: object; steps: Step[] }>;
  };

  it('never moves a tag of the releases', () => {
    const { with: build } = uses(body, 'docker/build-push-action');
    expect(build!.tags).toBe(
      '${{ env.IMAGE_NAME }}:${{ steps.source.outputs.commit }}',
    );
    expect(body).not.toMatch(/(?<!ubuntu-)latest/);
    expect(body).not.toContain('metadata-action');
  });

  it('starts neither on a push nor with the rights of the repository on foreign code', () => {
    expect(Object.keys(document.on)).toEqual(
      given.automatic
        ? ['workflow_dispatch', 'pull_request']
        : ['workflow_dispatch'],
    );
    expect(document.jobs.build.if).toBe(
      "${{ github.repository_id == '4242' && (github.event_name != 'pull_request' || " +
        'github.event.pull_request.head.repo.id == github.event.pull_request.base.repo.id) }}',
    );
  });

  it('has no more rights than it needs, and leaves none in what it builds', () => {
    expect(document.permissions).toEqual({});
    expect(document.jobs.build.permissions).toEqual({
      contents: 'read',
      ...(given.registryHost ? {} : { packages: 'write' }),
    });
    expect(uses(body, 'actions/checkout').with).toEqual({
      ref: '${{ steps.source.outputs.commit }}',
      'persist-credentials': false,
    });
  });

  it('puts nothing into a script that GitHub fills in, and never what a person writes', () => {
    for (const { run } of stepsOf(body)) expect(run ?? '').not.toContain('${{');
    expect(body).not.toMatch(
      /head_ref|ref_name|head\.ref|\.title|\.body|\.user|\.label|github\.sha/,
    );
  });

  it('builds one image and nothing beside it, so cleaning it up leaves nothing', () => {
    expect(uses(body, 'docker/build-push-action').with!.provenance).toBe(false);
  });

  it('builds nothing outside the repository, and looks before it logs in', () => {
    const steps = stepsOf(body);
    const check = steps.findIndex((s) => s.env?.DOCKERFILE);
    const login = steps.findIndex((s) => s.uses?.startsWith('docker/login'));
    expect(check).toBeGreaterThan(
      steps.findIndex((s) => s.uses?.startsWith('actions/checkout')),
    );
    expect(check).toBeLessThan(login);

    const home = mkdtempSync(join(tmpdir(), 'preview-context-'));
    const root = join(home, 'work');
    mkdirSync(join(home, '.docker'));
    mkdirSync(join(root, 'apps/web'), { recursive: true });
    writeFileSync(join(home, '.docker/config.json'), '{}');
    writeFileSync(join(root, 'Dockerfile'), 'FROM scratch');
    mkdirSync(join(home, 'work-else'));
    symlinkSync(join(home, '.docker'), join(root, 'login'));
    symlinkSync(join(home, '.docker/config.json'), join(root, 'Leak'));
    symlinkSync(join(root, 'apps/web'), join(root, 'inside'));
    const stays = (CONTEXT: string, DOCKERFILE = 'Dockerfile') => {
      try {
        runScript(steps[check].run!, {
          CONTEXT,
          DOCKERFILE,
          GITHUB_WORKSPACE: root,
        });
        return true;
      } catch {
        return false;
      }
    };
    try {
      expect(
        ['.', 'apps/web', './apps/web/', 'inside'].map((c) => stays(c)),
      ).toEqual([true, true, true, true]);
      expect(
        ['login', '..', '../work-else', 'apps/../../.docker'].map((c) =>
          stays(c),
        ),
      ).toEqual([false, false, false, false]);
      expect(stays('.', 'Leak')).toBe(false);
    } finally {
      rmSync(home, { recursive: true });
    }
  });

  it('reads only secrets of its own', () => {
    const own = [
      ...(given.registryHost
        ? ['FLUI_PREVIEW_USER_SHOP_WEB', 'FLUI_PREVIEW_TOKEN_SHOP_WEB']
        : ['GITHUB_TOKEN']),
      ...(given.reports ? ['FLUI_PREVIEW_KEY_SHOP_WEB'] : []),
    ];
    expect([...body.matchAll(/secrets\.(\w+)/g)].map((m) => m[1])).toEqual(own);
    const { with: build } = uses(body, 'docker/build-push-action');
    expect(JSON.stringify(build)).not.toMatch(/secret/i);
    expect(build!['build-args']).toBe(
      given.buildArgs ? 'NODE_ENV=production\n' : undefined,
    );
  });

  it('shares no cache with the releases, nor between pull requests', () => {
    const { with: build } = uses(body, 'docker/build-push-action');
    expect(build!['cache-from']).toBe('${{ steps.source.outputs.cache_from }}');
    expect(build!['cache-to']).toBe('${{ steps.source.outputs.cache_to }}');
    const [source] = stepsOf(body);
    const said = (PULL_REQUEST: string) =>
      runScript(source.run!, { COMMIT, PULL_REQUEST });
    expect(said('12')).toBe(
      `commit=${COMMIT}\npull_request=12\n` +
        'cache_from=type=gha,scope=flui-preview-shop-web-12\n' +
        'cache_to=type=gha,mode=max,scope=flui-preview-shop-web-12\n',
    );
    expect(said('')).toBe(`commit=${COMMIT}\npull_request=\n`);
  });

  it.each([
    ['main', ''],
    ['$(id)', ''],
    [`${COMMIT}\nevil=1`, ''],
    [COMMIT.slice(0, 7), ''],
    [COMMIT, '12"; id; "'],
    [COMMIT, '12\nevil=1'],
    [COMMIT, '12,scope=buildkit'],
  ])('stops at commit %j, pull request %j', (commit, pr) => {
    const [source] = stepsOf(body);
    expect(() =>
      runScript(source.run!, { COMMIT: commit, PULL_REQUEST: pr }),
    ).toThrow();
  });
});

describe('what a preview build reports', () => {
  const step = stepsOf(previewWorkflow(params)).at(-1)!;
  const report: PreviewReport = {
    appId: APP,
    event: 'pull_request',
    pullRequest: '12',
    commitSha: COMMIT,
    runId: '77',
    status: 'success',
    imageDigest: DIGEST,
  };
  const send = (more: Record<string, string> = {}) =>
    runScript(step.run!, {
      FLUI_APP_ID: APP,
      FLUI_STACK_ID: STACK,
      FLUI_PREVIEW_KEY: 'the key',
      REPORT_URL: params.reportUrl,
      COMMIT,
      PULL_REQUEST: '12',
      DIGEST,
      OUTCOME: 'success',
      EVENT: 'pull_request',
      RUN_ID: '77',
      ...more,
    }).split('\n');

  it('is signed as Flui expects, and never carries the key', () => {
    const sent = send();
    expect(JSON.parse(sent.find((a) => a.startsWith('{'))!)).toEqual(report);
    expect(sent).toContain(
      `X-Flui-Token: ${previewReportToken('the key', STACK, report)}`,
    );
    expect(sent.join('\n')).not.toContain('the key');
  });

  it('says a build that failed, for no pull request, the same way', () => {
    const sent = send({ OUTCOME: 'failure', PULL_REQUEST: '', DIGEST: '' });
    const failed: PreviewReport = {
      ...report,
      pullRequest: '',
      status: 'failed',
      imageDigest: '',
    };
    expect(JSON.parse(sent.find((a) => a.startsWith('{'))!)).toEqual(failed);
    expect(sent).toContain(
      `X-Flui-Token: ${previewReportToken('the key', STACK, failed)}`,
    );
  });

  it('is not sent without a key', () => {
    expect(() => send({ FLUI_PREVIEW_KEY: '' })).toThrow();
  });
});

describe('a preview build next to the releases', () => {
  it('has a workflow no version of Flui takes for one of a release', () => {
    for (const slug of ['shop', 'flui', 'preview-shop']) {
      const file = previewWorkflowFileName(slug);
      const path = `.github/workflows/${file}`;
      const name = /^name: (.+)$/m.exec(
        previewWorkflow({ ...params, appSlug: slug }),
      )![1];
      expect(isFluiWorkflowRun({ path, name })).toBe(false);
      expect(path.endsWith(`/${fluiWorkflowFileName(slug)}`)).toBe(false);
      expect(path.endsWith('/flui.yml')).toBe(false);
    }
  });

  it('has an image nobody can report as a release', () => {
    for (const subPath of [undefined, 'apps/web']) {
      const name = previewPackageOf('Shop', APP);
      const composed = composeGhcrImageRef({
        owner: 'acme',
        repoName: 'Shop',
        tag: 'aaaaaaa',
        subPath,
      });
      for (const fromTag of [true, false]) {
        const reported = `ghcr.io/acme/${name}:aaaaaaa`;
        expect(imageOfBuild({ reported, composed, subPath, fromTag })).toBe(
          composed,
        );
      }
      expect(isPreviewPackageOf(name, APP)).toBe(true);
      expect(
        isPreviewPackageOf(composed.split('/').slice(2).join('/'), APP),
      ).toBe(false);
    }
    const host = 'registry.example.test';
    for (const at of [`:${COMMIT}`, `@${DIGEST}`]) {
      const ref = `${host}/apps/${APP}-previews${at}`;
      expect(isOwnFluiImageRef(ref, host, APP)).toBe(false);
    }
  });

  it('has a package of its own for each application, by a name GitHub takes', () => {
    const NAME = /^[a-z0-9]+((\.|_|__|-+)[a-z0-9]+)*$/;
    const other = STACK;
    for (const repo of [
      'Shop',
      '.github',
      '_x_',
      'a..b',
      '___',
      'r'.repeat(100),
    ]) {
      const name = previewPackageOf(repo, APP);
      expect(name).toMatch(NAME);
      expect(`ghcr.io/${'o'.repeat(39)}/${name}`.length).toBeLessThan(255);
      expect(name).not.toBe(previewPackageOf(repo, other));
      expect(isPreviewPackageOf(name, APP)).toBe(true);
      expect(isPreviewPackageOf(name, other)).toBe(false);
    }
  });
});
