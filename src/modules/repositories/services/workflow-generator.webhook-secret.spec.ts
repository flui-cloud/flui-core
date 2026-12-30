import { execFileSync } from 'node:child_process';
import { load } from 'js-yaml';
import { FLUI_WEBHOOK_SECRET, webhookSecretName } from './webhook-secret';
import { WorkflowGeneratorService } from './workflow-generator.service';

/**
 * Both generators write a file into somebody else's repository, and V1 is still
 * routed (`POST /applications/:id/generate-workflow`) even though the wizard
 * only calls V3. A fix that covered one of the two would leave the same deploy
 * trigger readable through the other, so the assertions below run against both
 * bodies and are made on the rendered text, not on the arguments.
 */
describe('the webhook credential in the generated workflow', () => {
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const SECRET = webhookSecretName('their-app');
  const service = new WorkflowGeneratorService();

  const bodies = (): Array<[string, string]> => [
    [
      'V1',
      service.generateWorkflow({
        branchName: 'main',
        githubUsername: 'someone',
        repoName: 'their-app',
        appSlug: 'their-app',
        fluiAppId: '3f6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b31',
        fluiWebhookUrl:
          'https://api.example.test/api/v1/webhooks/github-actions',
        framework: 'nextjs',
      }),
    ],
    [
      'V3',
      service.generateWorkflowV3({
        branchName: 'main',
        githubOwner: 'someone',
        repoName: 'their-app',
        appSlug: 'their-app',
        fluiAppId: '3f6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b31',
        fluiWebhookUrl:
          'https://api.example.test/api/v1/webhooks/github-actions',
      }),
    ],
  ];

  it.each(bodies())(
    '%s calls the webhook without carrying a credential',
    (_, body) => {
      expect(body).toContain('X-Flui-Token');
      expect(body).toContain(`X-Flui-Token: $${FLUI_WEBHOOK_SECRET}`);
      expect(body).toContain(
        `${FLUI_WEBHOOK_SECRET}: \${{ secrets.${SECRET} }}`,
      );
    },
  );

  /**
   * The `fluiAppId` above is itself a UUID and is meant to be in the file — it
   * identifies the application, it does not authorise anything. So this checks
   * that the app id is the *only* UUID left.
   */
  it.each(bodies())(
    '%s holds no secret-shaped value beyond the app id',
    (_, body) => {
      const withoutAppId = body.replace(
        'FLUI_APP_ID: 3f6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b31',
        '',
      );
      expect(withoutAppId).not.toMatch(UUID);
    },
  );

  it.each(bodies())(
    '%s refuses to post rather than post uncredentialed',
    (_, body) => {
      expect(body).toContain(`if [ -z "$${FLUI_WEBHOOK_SECRET}" ]; then`);
      expect(body).toContain('::error::');
      expect(body).toContain('exit 1');
      expect(body).not.toContain(`secrets.${SECRET} ||`);
      expect(body).not.toContain(`|| secrets.${SECRET}`);
    },
  );

  /**
   * The registry login keeps its fallback: `GITHUB_TOKEN` is a second
   * credential that actually works. There is no second webhook credential,
   * which is why the two lines look different on purpose.
   */
  it.each(bodies())('%s leaves the GHCR login fallback alone', (_, body) => {
    expect(body).toContain(
      'password: ${{ secrets.FLUI_GHCR_TOKEN || secrets.GITHUB_TOKEN }}',
    );
  });

  /** Runs the notify step a build would run, and returns what it would send. */
  const sent = (
    body: string,
    name: RegExp,
    refName: string,
    refType: string,
  ): Record<string, string> => {
    const { jobs } = load(body) as {
      jobs: Record<
        string,
        { steps: { name: string; run: string; env: Record<string, string> }[] }
      >;
    };
    const step = Object.values(jobs)
      .flatMap((job) => job.steps)
      .find((s) => s.name.startsWith('Notify Flui') && name.test(s.name))!;
    const values: Record<string, string> = {
      'github.sha': 'abcdef1234567890',
      'github.ref_name': refName,
      'github.ref_type': refType,
      'github.run_id': '901',
      'steps.build.outputs.digest': 'sha256:0a',
      'env.IMAGE_NAME': 'ghcr.io/someone/their-app',
      'env.FLUI_APP_ID': 'a1',
    };
    const fill = (text: string) =>
      text.replace(
        /\$\{\{ ([\w.]+) \}\}/g,
        (_, key: string) => values[key] ?? 'secret',
      );
    const env = Object.fromEntries(
      Object.entries(step.env).map(([key, value]) => [key, fill(value)]),
    );
    const out = execFileSync(
      'bash',
      ['-c', `curl() { printf '%s' "\${@: -1}"; }\n${fill(step.run)}`],
      { env: { PATH: process.env.PATH, ...env } },
    );
    return JSON.parse(out.toString()) as Record<string, string>;
  };

  it.each(bodies())(
    '%s names the run, its ref and what it pushed',
    (_, body) => {
      expect(body).toMatch(/id: build\n\s+uses: docker\/build-push-action/);
      expect(sent(body, /success/, 'main', 'branch')).toEqual({
        appId: 'a1',
        imageRef: 'ghcr.io/someone/their-app:abcdef1',
        imageDigest: 'sha256:0a',
        commitSha: 'abcdef1234567890',
        branch: 'main',
        refType: 'branch',
        runId: '901',
        status: 'success',
      });
      expect(sent(body, /success/, 'v1.2.0', 'tag').imageRef).toBe(
        'ghcr.io/someone/their-app:1.2.0',
      );
      expect(sent(body, /failure/, 'main', 'branch')).toEqual({
        appId: 'a1',
        commitSha: 'abcdef1234567890',
        branch: 'main',
        refType: 'branch',
        runId: '901',
        status: 'failed',
      });
    },
  );

  it.each(bodies())(
    '%s never runs what a branch or tag is called',
    (_, body) => {
      const name = 'v1$(echo${IFS}ran)"`echo${IFS}ran`';
      for (const step of [/success/, /failure/]) {
        expect(sent(body, step, name, 'tag').branch).toBe(name);
      }
    },
  );

  it('says nothing about a secret when the webhook call is not generated', () => {
    const body = service.generateWorkflowV3({
      branchName: 'main',
      githubOwner: 'someone',
      repoName: 'their-app',
      appSlug: 'their-app',
      fluiAppId: '3f6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b31',
      fluiWebhookUrl: 'https://api.example.test/api/v1/webhooks/github-actions',
      backendPollingOnly: true,
    });
    expect(body).not.toContain('X-Flui-Token');
    expect(body).not.toContain(FLUI_WEBHOOK_SECRET);
  });
});
