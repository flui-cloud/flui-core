import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  ApplicationManifestEnvVar,
  ApplicationManifest,
} from '@flui-cloud/spec';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationEnvVar } from '../../applications/interfaces/source-config.interface';
import { parseApplicationManifest } from '../../applications/utils/application-manifest.util';
import {
  materializeDeclaredSecrets,
  requestSensitiveVars,
} from '../../applications/utils/env-write.util';
import { normalizeManifestEnv } from '../../applications/utils/manifest-env.util';
import { CatalogAppDefinitionEntity } from '../../catalog/entities/catalog-app-definition.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { resolveInstallOptions } from '../../catalog/utils/catalog-options.util';
import { StackCatalogSourceService } from '../services/stack-catalog-source.service';
import { wireStackManifest } from './wire-stack-manifest';
import { StackRepositorySourceService } from '../services/stack-repository-source.service';
import { BOB, PROJECT_A, stackWorld } from './stack-world';

interface Deploy {
  yaml: string;
  clusterId: string;
  projectId: string;
  repoFullName: string;
  branch: string;
  envOverrides: Record<string, string>;
  overrides: { name?: string; exposure?: 'public' | 'internal' };
  validateOnly?: boolean;
  allowMasterPlacement?: boolean;
}

/** The stacks services with a GitHub, a catalog and the two ways to create an application, in memory. */
export function stackImportWorld(bindings: object[] = []) {
  const w = stackWorld(bindings);
  const repositories: Array<{
    id: string;
    userId: string;
    repositoryFullName: string;
  }> = [];
  const files = new Map<string, Array<{ path: string; content: string }>>();
  const definitions: CatalogAppDefinitionEntity[] = [];
  /** By application or catalog slug: refuse before anything, or after the row is there. */
  const broken = new Map<string, 'before' | 'after'>();
  const deployed: Deploy[] = [];
  const installed: string[] = [];
  const lock = w.lock;
  let made = 0;

  const repository = (
    fullName: string,
    branch: string,
    manifests: Record<string, string>,
    userId = BOB.userId,
  ) => {
    const known = repositories.find(
      (r) => r.repositoryFullName === fullName && r.userId === userId,
    );
    const row = known ?? {
      id: `repo-${repositories.length + 1}`,
      userId,
      repositoryFullName: fullName,
    };
    if (!known) repositories.push(row);
    files.set(
      `${fullName}@${branch}`,
      Object.entries(manifests).map(([path, content]) => ({ path, content })),
    );
    return row;
  };

  const deployFromYaml = async (userId: string, dto: Deploy) => {
    const manifest = parseApplicationManifest(dto.yaml);
    if (dto.validateOnly) return { checks: [] };
    const name = dto.overrides.name ?? manifest.metadata.name;
    if (broken.get(name) === 'before') throw new Error(`${name} went wrong`);
    const { id: repositoryId } = repositories.find(
      (r) => r.repositoryFullName === dto.repoFullName && r.userId === userId,
    )!;
    deployed.push(dto);
    const existing = w.apps.rows.find(
      (a) =>
        a.name === name &&
        a.projectId === dto.projectId &&
        a.clusterId === dto.clusterId &&
        (a.sourceConfig as { repositoryId?: string })?.repositoryId ===
          repositoryId,
    );
    const declared = normalizeManifestEnv(manifest.deploy.env);
    const app =
      existing ??
      w.app(`${name}-${++made}`, {
        name,
        userId,
        projectId: dto.projectId,
        clusterId: dto.clusterId,
        status: 'pending' as never,
        sourceType: ApplicationSourceType.GIT_BUILD,
        sourceConfig: {
          type: 'git_build',
          repositoryId,
          branch: dto.branch,
          subPath: files
            .get(`${dto.repoFullName}@${dto.branch}`)!
            .find((f) => f.content === dto.yaml)!
            .path.replace(/\/?flui\.yaml$/, ''),
        } as never,
        exposure: (dto.overrides.exposure ??
          manifest.deploy.exposure ??
          'public') as never,
        metadata: dto.overrides.exposure
          ? {
              'flui.deploy.overrides': JSON.stringify({
                exposure: dto.overrides.exposure,
              }),
            }
          : {},
        env: envOf(declared, dto.envOverrides),
      });
    if (broken.get(name) === 'after') throw new Error(`${name} went wrong`);
    app.status = 'running' as never;
    for (const service of servicesOf(manifest)) {
      const installId = `${app.id}-${service.name}`;
      w.install(installId, [], {
        catalogAppDefinitionId: definitions.find(
          (d) => d.slug === service.block,
        )?.id,
        projectId: dto.projectId,
        status: CatalogInstallStatus.RUNNING,
      });
      w.app(`${installId}-app`, {
        projectId: dto.projectId,
        metadata: { catalogInstallId: installId },
      });
      w.services.rows.push({
        id: installId,
        applicationId: app.id,
        name: service.name,
        catalogInstallId: installId,
        bbApplicationId: `${installId}-app`,
        deletedAt: null,
      } as never);
    }
    return { applicationId: app.id };
  };

  const source = new StackRepositorySourceService(
    w.apps as never,
    {
      findByUserIdAndFullName: async (userId: string, fullName: string) =>
        repositories.find(
          (r) =>
            r.userId === userId &&
            r.repositoryFullName.toLowerCase() === fullName.toLowerCase(),
        ) ?? null,
      findOwnedById: async (id: string, userId: string) =>
        repositories.find((r) => r.id === id && r.userId === userId) ?? null,
    } as never,
    {
      getFluiManifests: async (
        _userId: string,
        owner: string,
        repo: string,
        ref: string,
      ) => ({
        manifests: (files.get(`${owner}/${repo}@${ref}`) ?? []).map((f) => ({
          ...f,
          ...read(f.content),
        })),
      }),
    } as never,
    { deployFromYaml } as never,
    {
      requestAppSecrets: async (id: string, keys: string[]) => {
        if (broken.has('variables')) throw new Error('the database went away');
        const app = w.apps.rows.find((a) => a.id === id)!;
        app.env = requestSensitiveVars(app.env, keys).env;
      },
    } as never,
    w.access,
  );

  const published = async (slug: string) => {
    const found = definitions.find((d) => d.slug === slug);
    if (!found) throw new Error(`Catalog app "${slug}" not found`);
    return found;
  };
  const installer = {
    preflight: async (slug: string) => {
      await published(slug);
    },
    previewCapacity: async () => ({ canDeploy: true }),
    install: async (
      slug: string,
      dto: Record<string, never>,
      userId: string,
      _email: string,
      place: { stackId: string; componentName: string },
    ) => {
      const definition = await published(slug);
      if (broken.has(slug)) throw new Error(`${slug} went wrong`);
      installed.push(slug);
      const id = `${slug}-${++made}`;
      w.install(id, [], {
        ...dto,
        userId,
        options: resolveInstallOptions(definition.manifest.spec, dto.options),
        catalogAppDefinitionId: definition.id,
        status: CatalogInstallStatus.PENDING,
        ...place,
      });
      return { operation: { id: `op-${id}` } };
    },
  };
  /** What the queue does later: the application is there and takes the place of its install. */
  const finishInstalls = async () => {
    for (const install of w.installs.rows) {
      if (install.status !== CatalogInstallStatus.PENDING) continue;
      const definition = definitions.find(
        (d) => d.id === install.catalogAppDefinitionId,
      )!;
      const spec = definition.manifest.spec as { exposure?: 'public' };
      w.app(`${install.id}-app`, {
        name: install.displayName,
        projectId: install.projectId,
        clusterId: install.clusterId,
        metadata: { catalogInstallId: install.id },
        exposure: ((install as { exposure?: string }).exposure ??
          spec.exposure ??
          'public') as never,
      });
      install.status = CatalogInstallStatus.RUNNING;
      await w.membership.followInstall(install.id);
    }
  };

  const files$ = wireStackManifest(
    {
      manager: w.manager,
      createQueryRunner: () => ({
        connect: async () => undefined,
        release: async () => undefined,
        query: async (sql: string) =>
          sql.includes('try') ? [{ held: lock.free }] : [],
      }),
    } as never,
    w.apps as never,
    w.installs as never,
    w.services as never,
    w.projects as never,
    w.access,
    w.service,
    w.membership,
    source,
    new StackCatalogSourceService(
      {
        findById: async (id: string) =>
          definitions.find((d) => d.id === id) ?? null,
      } as never,
      {
        findPublishedBySlug: published,
        assertCatalogAppInstallableOnCluster: async () => undefined,
      } as never,
      installer as never,
    ),
  );

  return {
    ...w,
    files: files$,
    repository,
    github: files,
    definitions,
    broken,
    deployed,
    installed,
    installer,
    finishInstalls,
    deployFromYaml,
    /** An application built from a repository, as `flui deploy` leaves it. */
    fromRepository: async (
      fullName: string,
      path: string,
      more: Partial<Deploy> = {},
    ): Promise<ApplicationEntity> => {
      const branch = more.branch ?? 'main';
      const { applicationId } = await deployFromYaml(BOB.userId, {
        yaml: files.get(`${fullName}@${branch}`)!.find((f) => f.path === path)!
          .content,
        clusterId: 'c1',
        projectId: PROJECT_A,
        repoFullName: fullName,
        branch,
        envOverrides: {},
        overrides: {},
        ...more,
      });
      deployed.length = 0;
      return w.apps.rows.find((a) => a.id === applicationId)!;
    },
  };
}

/** As the listing of a repository says it, one bad file among them. */
function read(content: string) {
  try {
    return {
      valid: true,
      name: parseApplicationManifest(content).metadata.name,
    };
  } catch (error) {
    return { valid: false, validationError: (error as Error).message };
  }
}

const servicesOf = (manifest: ApplicationManifest) =>
  (manifest.deploy as { services?: Array<{ name: string; block: string }> })
    .services ?? [];

function envOf(
  declared: ApplicationManifestEnvVar[],
  given: Record<string, string>,
): ApplicationEnvVar[] {
  const env: ApplicationEnvVar[] = Object.entries(given).map(
    ([name, value]) => ({
      name,
      value: `sealed:${value}`,
      secret: true,
      source: 'user',
    }),
  );
  for (const e of declared) {
    if (e.name in given) continue;
    const fallback = e.valueFrom?.userInput?.default;
    if (e.value !== undefined) {
      env.push({ name: e.name, value: e.value, source: 'manifest' });
    } else if (fallback !== undefined) {
      env.push({ name: e.name, value: fallback, source: 'user' });
    }
  }
  return materializeDeclaredSecrets(env, declared);
}
