import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { ApplicationManifest } from '../../applications/interfaces/application-manifest.interface';
import {
  ApplicationEnvVar,
  GitBuildSourceConfig,
} from '../../applications/interfaces/source-config.interface';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { AppConfigService } from '../../applications/services/app-config.service';
import { ApplicationSourceDeployService } from '../../applications/services/application-source-deploy.service';
import { parseApplicationManifest } from '../../applications/utils/application-manifest.util';
import { readStoredOverrides } from '../../applications/utils/deploy-overrides.util';
import { pendingEnvKeys } from '../../applications/utils/env-write.util';
import {
  applyEnvironmentProfile,
  normalizeManifestEnv,
  pickAppManifest,
} from '../../applications/utils/manifest-env.util';
import { RepositoriesRepository } from '../../repositories/repositories/repositories.repository';
import { RepositoriesService } from '../../repositories/services/repositories.service';
import {
  DEFAULT_MANIFEST_PATH,
  StackManifestComponent,
  fullNameOfClone,
  repositoryFullName,
  repositoryUrl,
  sameRepository,
} from '../core/stack-manifest.core';
import { StackImportAction } from '../dto/stack-manifest.dto';
import { cannotExport } from '../stack-errors';
import {
  DescribedComponent,
  ImportTarget,
  PlannedComponent,
  reasonOf,
  unusedValues,
} from './stack-source';

type ManifestEnv = ReturnType<typeof normalizeManifestEnv>[number];

/** Components that come from the flui.yaml of a repository. */
@Injectable()
export class StackRepositorySourceService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    private readonly repositories: RepositoriesRepository,
    private readonly files: RepositoriesService,
    private readonly deploys: ApplicationSourceDeployService,
    private readonly variables: AppConfigService,
    private readonly access: ApplicationAccessService,
  ) {}

  /** The questions a deploy asks, for an application that is there already or a new one. */
  private gateFor({ user, clusterId, projectId }: ImportTarget) {
    return {
      authorize: async (existing: ApplicationEntity | null) => {
        if (existing) await this.access.assertCanRedeploy(user, existing);
        else await this.access.assertCanCreate(user, { clusterId, projectId });
      },
      readable: (apps: ApplicationEntity[]) =>
        this.access.filterReadable(user, apps),
    };
  }

  async describe(app: ApplicationEntity): Promise<DescribedComponent> {
    const { branch, subPath } = app.sourceConfig as GitBuildSourceConfig;
    const fullName = await this.fullNameOf(app);
    if (!fullName || !branch) {
      throw cannotExport(
        `Flui does not know the repository "${app.name}" was built from.`,
      );
    }
    const notes: string[] = [];
    let path = subPath
      ? `${subPath}/${DEFAULT_MANIFEST_PATH}`
      : DEFAULT_MANIFEST_PATH;
    let manifest: ApplicationManifest | null = null;
    let several = false;
    try {
      const { manifests } = await this.manifestsAt(
        app.userId,
        fullName,
        branch,
      );
      several = manifests.length > 1;
      const own = pickAppManifest(manifests, app.name, subPath);
      if (own) {
        path = own.path;
        manifest = this.read(own.content!, branch);
      }
    } catch (error) {
      notes.push(
        `"${app.name}": Flui could not read ${fullName} now (${reasonOf(error)}), so check that its flui.yaml is ${path}.`,
      );
      return {
        component: this.component(app, { fullName, branch, path }, null),
        notes,
      };
    }
    if (!manifest) {
      throw cannotExport(
        several
          ? `Flui cannot tell which flui.yaml on branch ${branch} of ${fullName} "${app.name}" was built from. Take the application out of the stack to export the rest.`
          : `There is no flui.yaml for "${app.name}" on branch ${branch} of ${fullName}, and a stack file only points at one. Add it to the repository, or take the application out of the stack.`,
      );
    }
    return {
      component: this.component(app, { fullName, branch, path }, manifest),
      notes,
    };
  }

  private component(
    app: ApplicationEntity,
    from: { fullName: string; branch: string; path: string },
    manifest: ApplicationManifest | null,
  ): DescribedComponent['component'] {
    const { exposure: chosen } = readStoredOverrides(app.metadata) ?? {};
    const declared = manifest && (manifest.deploy.exposure ?? 'public');
    const exposure =
      chosen || (declared && declared !== app.exposure)
        ? app.exposure
        : undefined;
    const variables = ownVariables(app.env ?? [], manifest);
    return {
      repository: {
        url: repositoryUrl(from.fullName),
        path: from.path,
        branch: from.branch,
        ...(manifest && manifest.metadata.name !== app.name
          ? { name: app.name }
          : {}),
      },
      ...(exposure === 'public' || exposure === 'internal' ? { exposure } : {}),
      ...(variables.length ? { variables } : {}),
    };
  }

  async plan(
    target: ImportTarget,
    component: StackManifestComponent,
    given: Record<string, string>,
    /** The component of that name the stack already has. */
    member: ApplicationEntity | null,
    inProject: ApplicationEntity[],
  ): Promise<PlannedComponent> {
    const { url, branch, path = DEFAULT_MANIFEST_PATH } = component.repository!;
    const fullName = repositoryFullName(url);
    const source = `${fullName}, ${path} on branch ${branch}`;
    const listed = component.variables ?? [];
    const identityOf = (name: string) =>
      JSON.stringify([fullName.toLowerCase(), branch, name]);
    const there = (app: ApplicationEntity): PlannedComponent => ({
      source,
      action: StackImportAction.EXISTS,
      application: app,
      identity: identityOf(app.name),
      missing: waitingFor(app, listed),
      message: unusedValues(given),
    });
    const blocked = (message: string, missing?: string[]) => ({
      source,
      action: StackImportAction.BLOCKED,
      message,
      missing,
    });

    if (member) {
      if (!(await this.isFrom(member, fullName, branch))) {
        return blocked(
          `The stack already has a component called "${component.name}", and it is another application.`,
        );
      }
      if (member.status !== ApplicationStatus.PENDING) {
        return there(member);
      }
    }

    const connected = await this.repositories.findByUserIdAndFullName(
      target.user.userId,
      fullName,
    );
    if (!connected) {
      return blocked(`Connect the repository ${fullName} to Flui first.`);
    }
    let content: string | undefined;
    let manifest: ApplicationManifest;
    try {
      const { manifests } = await this.manifestsAt(
        target.user.userId,
        fullName,
        branch,
      );
      content = manifests.find((m) => m.path === path)?.content;
      if (content === undefined) {
        return blocked(`There is no ${path} on branch ${branch}.`);
      }
      manifest = this.read(content, branch);
    } catch (error) {
      return blocked(reasonOf(error));
    }

    const name = component.repository!.name ?? manifest.metadata.name;
    const identity = { fullName, branch, name, clusterId: target.clusterId };
    const existing = member ?? (await this.findIn(inProject, identity));
    if (existing && existing.status !== ApplicationStatus.PENDING) {
      return there(existing);
    }
    const { repositoryId } = (existing?.sourceConfig ??
      {}) as GitBuildSourceConfig;
    if (existing && repositoryId !== connected.id) {
      return blocked(
        `Somebody else started creating "${name}" and did not finish. They can import the file again, or remove it.`,
      );
    }

    const missing = listed.filter((v) => given[v] === undefined);
    const answered = missing.filter((v) =>
      normalizeManifestEnv(manifest.deploy.env).some(
        (e) => e.name === v && givesValue(e),
      ),
    );
    if (answered.length) {
      return blocked(
        `${answered.join(', ')} had a value of its own, different from the one in ${path}. Give it, or take it out of the file to use the one in ${path}.`,
        missing,
      );
    }

    const dto = {
      yaml: content,
      clusterId: target.clusterId,
      projectId: target.projectId,
      repoFullName: connected.repositoryFullName,
      branch,
      envOverrides: given,
      secretEnvKeys: Object.keys(given),
      overrides: {
        ...(name !== manifest.metadata.name ? { name } : {}),
        ...(component.exposure ? { exposure: component.exposure } : {}),
      },
      allowMasterPlacement: target.allowMasterPlacement,
    };
    const gate = this.gateFor(target);
    try {
      const { checks } = await this.deploys.deployFromYaml(
        target.user.userId,
        { ...dto, validateOnly: true },
        target.user.email,
        gate,
      );
      const against = (checks ?? []).filter((c) => c.status === 'fail');
      if (against.length) {
        return blocked(against.map((c) => c.detail).join(' '), missing);
      }
    } catch (error) {
      return blocked(reasonOf(error), missing);
    }

    return {
      source,
      action: existing ? StackImportAction.FINISH : StackImportAction.CREATE,
      missing,
      application: existing ?? undefined,
      identity: identityOf(name),
      services: servicesOf(manifest),
      create: async () => {
        const { applicationId } = await this.deploys.deployFromYaml(
          target.user.userId,
          dto,
          target.user.email,
          gate,
        );
        if (missing.length) {
          await this.variables.requestAppSecrets(applicationId, missing);
        }
        return { applicationId };
      },
      leftBehind: async () =>
        this.findIn(
          await this.apps.find({
            where: { projectId: target.projectId, deletedAt: IsNull() },
          }),
          identity,
        ),
    };
  }

  private async findIn(
    apps: ApplicationEntity[],
    wanted: {
      fullName: string;
      branch: string;
      name: string;
      clusterId: string;
    },
  ): Promise<ApplicationEntity | null> {
    for (const app of apps) {
      if (app.name !== wanted.name || app.clusterId !== wanted.clusterId) {
        continue;
      }
      if (await this.isFrom(app, wanted.fullName, wanted.branch)) return app;
    }
    return null;
  }

  private async isFrom(
    app: ApplicationEntity,
    fullName: string,
    branch: string,
  ): Promise<boolean> {
    if (app.sourceType !== ApplicationSourceType.GIT_BUILD) return false;
    if ((app.sourceConfig as GitBuildSourceConfig).branch !== branch) {
      return false;
    }
    const own = await this.fullNameOf(app);
    return !!own && sameRepository(own, fullName);
  }

  private async fullNameOf(app: ApplicationEntity): Promise<string | null> {
    const { repositoryId, gitUrl } = app.sourceConfig as GitBuildSourceConfig;
    const row = repositoryId
      ? await this.repositories.findOwnedById(repositoryId, app.userId)
      : null;
    return row?.repositoryFullName ?? fullNameOfClone(gitUrl);
  }

  private manifestsAt(userId: string, fullName: string, branch: string) {
    const [owner, repo] = fullName.split('/');
    return this.files.getFluiManifests(userId, owner, repo, branch);
  }

  private read(content: string, branch: string): ApplicationManifest {
    return applyEnvironmentProfile(parseApplicationManifest(content), branch);
  }
}

/** Marked as waiting, or listed by the file and never written: marking it can have failed. */
function waitingFor(app: ApplicationEntity, listed: string[]): string[] {
  const env = app.env ?? [];
  const absent = listed.filter((v) => !env.some((e) => e.name === v));
  return [...new Set([...absent, ...pendingEnvKeys(env)])];
}

const servicesOf = (manifest: ApplicationManifest): string[] =>
  (
    (manifest.deploy as { services?: Array<{ name: string }> }).services ?? []
  ).map((service) => service.name);

/** Whether a flui.yaml says what the variable is, rather than that it exists. */
function givesValue(e: ManifestEnv): boolean {
  if (e.value !== undefined) return true;
  const from = e.valueFrom;
  if (!from) return false;
  return !from.userInput || from.userInput.default !== undefined;
}

/**
 * The variables whose value is of this installation: not written by the
 * flui.yaml, nor wired or generated by Flui. One still at the default its
 * flui.yaml offers is not one of them.
 */
function ownVariables(
  env: ApplicationEnvVar[],
  manifest: ApplicationManifest | null,
): string[] {
  const defaults = new Map(
    normalizeManifestEnv(manifest?.deploy.env).map((e) => [
      e.name,
      e.valueFrom?.userInput?.default,
    ]),
  );
  return env
    .filter((e) => {
      if (e.externalSecretRef || e.generated || e.source === 'link') {
        return false;
      }
      if (e.pending) return true;
      if (e.source === 'manifest') return false;
      return !!e.secret || defaults.get(e.name) !== e.value;
    })
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}
