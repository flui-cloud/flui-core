import { PreviewWorkflowEntity } from '../../preview-builds/entities/preview-workflow.entity';
import { workflowMissing } from '../../preview-builds/preview-errors';
import { PreviewGithubService } from '../../preview-builds/services/preview-github.service';
import { FakeGithub } from '../../preview-builds/testing/fake-github';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';

export const SHOP = 'stack-shop';

const fluiYaml = (name: string, preview: Record<string, string>) =>
  [
    'apiVersion: flui.cloud/v1beta1',
    'kind: Application',
    'metadata:',
    `  name: ${name}`,
    'deploy:',
    '  port: 3000',
    '  env:',
    '    LOG_LEVEL: info',
    'environments:',
    '  preview:',
    '    env:',
    ...Object.entries(preview).map(([k, v]) => `      ${k}: "${v}"`),
  ].join('\n');

/** Two repositories, the applications built from them, and GitHub over both. */
export function previewsGithub() {
  const github = {
    shop: new FakeGithub(42, 'acme/shop'),
    site: new FakeGithub(43, 'acme/site'),
  };
  const app = (id: string, repo: string, subPath?: string, stackId = SHOP) => ({
    id,
    name: id,
    componentName: id,
    slug: id,
    stackId,
    repo,
    sourceConfig: { type: 'git_build', subPath },
  });
  const apps = new MemoryRepository<ReturnType<typeof app>>([
    app('api', 'shop', 'api'),
    app('web', 'shop', 'web'),
    app('site', 'site'),
  ]);
  const workflows = new MemoryRepository<Partial<PreviewWorkflowEntity>>(
    apps.rows.map((a) => ({
      applicationId: a.id,
      githubRepositoryId: String(github[a.repo as 'shop'].id),
      registryHost: 'registry.example.test',
      forks: false,
    })),
  );
  const subject = async (id: string) => {
    const found = apps.rows.find((a) => a.id === id);
    if (!workflows.rows.some((w) => w.applicationId === id)) {
      throw workflowMissing(id, 'its repository has no preview workflow.');
    }
    const { fullName, id: githubId } = github[found.repo as 'shop'];
    const [owner, repositoryName] = fullName.split('/');
    return {
      app: found,
      repository: {
        userId: 'u',
        owner,
        repositoryName,
        repositoryFullName: fullName,
        githubId: String(githubId),
      },
      workflow: {
        ...workflows.rows.find((w) => w.applicationId === id),
        branch: 'main',
        imageName: `registry.example.test/apps/${found.id}-previews`,
        automatic: false,
      },
    };
  };
  const githubService = new PreviewGithubService({
    getOctokit: async () => {
      // Each call says which repository it is about.
      const kits = {
        shop: github.shop.octokit(),
        site: github.site.octokit(),
      };
      const route = (group: string) =>
        new Proxy(
          {},
          {
            get: (_, name: string) => (asked: { repo: string }) =>
              (kits as any)[asked.repo][group][name](asked),
          },
        );
      return Object.fromEntries(
        ['repos', 'pulls', 'git', 'actions', 'issues'].map((g) => [
          g,
          route(g),
        ]),
      );
    },
  } as never);
  /** The flui.yaml of an application, at every commit or at one of its own. */
  const says = (
    id: string,
    preview: Record<string, string>,
    { commit, text }: { commit?: string; text?: string } = {},
  ) => {
    const { repo, sourceConfig } = apps.rows.find((a) => a.id === id);
    const path = [sourceConfig.subPath, 'flui.yaml'].filter(Boolean).join('/');
    const files = {
      [path]: text ?? fluiYaml(id, preview),
    };
    const { files: all, filesAt } = github[repo as 'shop'];
    if (commit) filesAt.set(commit, files);
    else Object.assign(all, files);
  };
  const linkedAs = async (id: string, githubId: string) => {
    const { repo } = apps.rows.find((a) => a.id === id);
    const { fullName, id: is } = github[repo as 'shop'];
    const [owner, repositoryName] = fullName.split('/');
    return String(is) === githubId
      ? { userId: 'u', owner, repositoryName, repositoryFullName: fullName }
      : null;
  };
  return { github, apps, workflows, subject, linkedAs, githubService, says };
}
