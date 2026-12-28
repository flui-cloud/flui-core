import { load } from 'js-yaml';
import { WorkflowGeneratorService } from '../services/workflow-generator.service';
import {
  assertWorkflowValues,
  isPlainValue,
  staysInRepository,
} from './workflow-values';

const refused = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    expect((error as { getStatus(): number }).getStatus()).toBe(400);
    return (error as Error).message;
  }
  throw new Error('It was taken.');
};

describe('a value that goes into a workflow', () => {
  it.each([
    'a\nb',
    'a\r',
    'a\u0085evil: x',
    'a\u2028b',
    'a\u2029b',
    'a\u0000',
    '${{ secrets.ANY }}',
    'x${{github.token}}',
  ])('is refused as %j', (value) => {
    expect(isPlainValue(value)).toBe(false);
  });

  it.each([
    '',
    'production',
    'a=b c',
    '$HOME ${X}',
    'è “fine”',
    'a\tb',
    '{{ x }}',
  ])('is taken as %j', (value) => {
    expect(isPlainValue(value)).toBe(true);
  });

  it.each([
    '..',
    '../x',
    'apps/../../.docker',
    '/home/runner/.docker',
    'https://example.test/repo.git',
    'git@example.test:a/b',
    'someone@example.test:a/b',
    ' /home/runner/.docker',
    '\u00a0/home/runner/.docker',
    '.. ',
    ' github.com/a/b',
    'github.com/a/b',
    '{{defaultContext}}',
  ])('%s is not a path inside the repository', (path) => {
    expect(staysInRepository(path)).toBe(false);
  });

  it.each([
    '.',
    'apps/web',
    './apps/web',
    'apps/../web',
    '..web',
    'a b/Dockerfile',
  ])('%s is a path inside the repository', (path) => {
    expect(staysInRepository(path)).toBe(true);
  });

  it.each([
    'v-${{ github.sha }}',
    '${{github.run_number}}/${{ github.ref_name }}',
    'https://api.example.test/?a=b#c: d',
    '${{ github.server_url }}/${{ github.repository_owner }}',
    'production\n',
  ])('a build argument may hold %s', (value) => {
    expect(() =>
      assertWorkflowValues({ buildArgs: { A: value } }),
    ).not.toThrow();
  });

  it.each([
    '${{ secrets.TOKEN }}',
    '${{ github.token }}',
    '${{ toJSON(secrets) }}',
    '${{ github.sha }}${{ secrets.TOKEN }}',
    '${{ github.sha || secrets.TOKEN }}',
    '${{${{ github.sha }} secrets.TOKEN }}',
    'a\n      - run: evil',
  ])('a build argument may not hold %j', (value) => {
    const message = refused(() =>
      assertWorkflowValues({ buildArgs: { A: value } }),
    );
    expect(message).toContain('The build argument A');
    expect(message).not.toContain('TOKEN');
  });

  it('refuses to have the Dockerfile read by something else', () => {
    for (const name of ['BUILDKIT_SYNTAX', 'buildkit_syntax']) {
      refused(() => assertWorkflowValues({ buildArgs: { [name]: 'x' } }));
    }
  });

  it('refuses what is not text where the request is not checked', () => {
    refused(() => assertWorkflowValues({ branch: ['main'] as never }));
    refused(() => assertWorkflowValues({ context: { a: 1 } as never }));
    refused(() => assertWorkflowValues({ buildArgs: { A: { b: 1 } } }));
    refused(() => assertWorkflowValues({ buildArgs: { 'A\nB': 'x' } }));
    expect(() =>
      assertWorkflowValues({ buildArgs: { A: 1, B: false } }),
    ).not.toThrow();
  });
});

describe('the workflow that builds releases', () => {
  const generator = new WorkflowGeneratorService();
  const base = {
    branchName: 'main',
    githubOwner: 'Someone',
    repoName: 'shop',
    appSlug: 'shop',
    fluiAppId: '3f6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b31',
    fluiWebhookUrl: 'https://api.example.test/hook',
    workflowFileName: 'flui-shop.yml',
  };
  type Workflow = {
    on: { push: { branches: string[]; paths?: string[] } };
    jobs: {
      'build-and-push': { steps: { with?: Record<string, string> }[] };
    };
  };
  const build = (yaml: string) => {
    const read = load(yaml) as Workflow;
    const { steps } = read.jobs['build-and-push'];
    return { push: read.on.push, step: steps.find((s) => s.with?.context)! };
  };

  it.each([
    [{ buildArgs: { A: 'x\n      - run: evil' } }],
    [{ buildArgs: { A: '${{ secrets.TOKEN }}' } }],
    [{ dockerfilePath: 'Dockerfile\n      - run: evil' }],
    [{ buildContext: '../../.docker' }],
    [{ branchName: 'main]\n  pull_request_target:' }],
    [{ subPath: 'a$(evil)' }],
    [{ subPath: 'a"; evil; "' }],
  ])('refuses %j', (given) => {
    const message = refused(() =>
      generator.generateWorkflowV3({ ...base, ...given }),
    );
    expect(message).not.toContain('evil');
  });

  it.each(['a],pull_request_target', "fix/it's", 'a,b', '#1', '{x}', '"q"'])(
    'keeps the branch %s one branch',
    (branchName) => {
      const { push } = build(
        generator.generateWorkflowV3({ ...base, branchName }),
      );
      expect(push.branches).toEqual([branchName]);
    },
  );

  it('keeps odd paths what they are', () => {
    const { push, step } = build(
      generator.generateWorkflowV3({
        ...base,
        subPath: 'apps/web',
        buildContext: 'apps/web: #1',
        dockerfilePath: "it's/Dockerfile",
      }),
    );
    expect(step.with).toMatchObject({
      context: 'apps/web: #1',
      file: "it's/Dockerfile",
    });
    expect(push.paths).toEqual([
      'apps/web/**',
      "it's/Dockerfile",
      '.github/workflows/flui-shop.yml',
    ]);
  });

  it('gives the older one the same care', () => {
    const older = {
      ...base,
      githubUsername: 'someone',
      framework: 'nextjs',
    };
    refused(() =>
      generator.generateWorkflow({
        ...older,
        nodeVersion: "20'\n      - run: x",
      }),
    );
    refused(() =>
      generator.generateWorkflow({ ...older, branchName: 'main\n  x:' }),
    );
    const yaml = generator.generateWorkflow({
      ...older,
      branchName: "it's",
    });
    expect(build(yaml).push.branches).toEqual(["it's"]);
    expect(yaml).toContain("github.ref == 'refs/heads/it''s' ||");
    refused(() =>
      generator.generateDockerfile({
        framework: 'angular',
        port: 80,
        appName: 'a\nRUN evil',
      }),
    );
    refused(() =>
      generator.generateDockerfile({
        framework: 'nextjs',
        port: 3000,
        packageManager: 'sh -c evil #' as never,
      }),
    );
  });
});
