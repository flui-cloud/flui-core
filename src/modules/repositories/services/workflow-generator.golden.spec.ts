import {
  WorkflowGeneratorService,
  WorkflowParamsV3,
} from './workflow-generator.service';

/** The files already in people's repositories, byte for byte. */
describe('the build workflow of an application', () => {
  const service = new WorkflowGeneratorService();
  const app = {
    branchName: 'main',
    repoName: 'Shop',
    appSlug: 'shop-web',
    fluiAppId: '3f6d1a2b-8c4e-4f7a-9b1d-2e5c7a9f0b31',
    fluiWebhookUrl: 'https://api.example.test/api/v1/webhooks/github-actions',
  };
  const v3 = (more: Partial<WorkflowParamsV3>) =>
    service.generateWorkflowV3({ ...app, githubOwner: 'Acme', ...more });

  it.each<[string, Partial<WorkflowParamsV3>]>([
    ['a single application', {}],
    ['one that is only polled', { backendPollingOnly: true }],
    [
      'one of a monorepo, with build arguments',
      {
        subPath: 'apps/web',
        dockerfilePath: 'docker/web.Dockerfile',
        buildContext: 'apps/web',
        buildArgs: { NODE_ENV: 'production' },
        workflowFileName: 'flui-shop-web.yml',
      },
    ],
    [
      'one on the registry of the instance',
      {
        registry: {
          host: 'registry.example.test',
          imageName: `registry.example.test/apps/${app.fluiAppId}`,
          secrets: {
            username: 'FLUI_REGISTRY_USER_SHOP_WEB',
            password: 'FLUI_REGISTRY_TOKEN_SHOP_WEB',
          },
        },
      },
    ],
  ])('is unchanged for %s', (_, more) => {
    expect(v3(more)).toMatchSnapshot();
  });

  it.each(['nextjs', 'spring-boot', 'django'])(
    'is unchanged for one set up by framework, %s',
    (framework) => {
      expect(
        service.generateWorkflow({
          ...app,
          githubUsername: 'Acme',
          framework,
        }),
      ).toMatchSnapshot();
    },
  );
});
