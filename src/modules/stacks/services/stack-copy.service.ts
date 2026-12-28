import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import {
  ApplicationManifestGeneratorService,
  GeneratedManifest,
} from '../../applications/services/application-manifest-generator.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CatalogSecretGeneratorService } from '../../catalog/services/catalog-secret-generator.service';
import { DbPoolerService } from '../../catalog/services/db-pooler.service';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { CopyManifests, detectReferences } from '../core/copy-detector.core';
import {
  CopyAnswers,
  CopyDestination,
  CopyRemap,
  remapStack,
} from '../core/copy-remap.core';
import {
  CopiedComponent,
  CopiedStack,
  SettleTools,
  settleCopy,
} from '../core/copy-settle.core';
import { CarriedKey, keysOfOriginal } from '../core/copy-keys.core';
import { ForkCopy, forkSnapshot } from '../core/fork-snapshot.core';
import { ChosenVersion, chooseVersions } from '../core/copy-versions.core';
import {
  CopyRefusal,
  StackSnapshot,
  hostOf,
  movingIn,
  photograph,
  snapshotFrom,
} from '../core/stack-snapshot.core';
import { StackCopyPlanDto, copyPlanDto } from '../dto/stack-copy.dto';
import type { StackResponseDto } from '../dto/stack-response.dto';
import type {
  StackInstanceDependencyChoice,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import { SharedDependencyOnCopy } from '../entities/stack.entity';
import {
  STACK_NOT_SAVED_CODE,
  stackChanging,
  stackCloning,
  stackConflict,
  stackCopyRefused,
} from '../stack-errors';
import { InstancePlaceService } from '../addresses/instance-place.service';
import { StackCopyReader } from './stack-copy-reader.service';
import { StacksService } from './stacks.service';

export interface CopyRequest {
  destination: CopyDestination;
  versions?: StackInstanceVersion[];
  answers?: CopyAnswers;
  /** Set for one that runs code of another repository: it takes nothing of the source along. */
  fork?: ForkCopy;
}

/** Who a copy is for, and what it was asked for with. */
export interface CopyAsker {
  originKey?: string;
  requestedBy: string | null;
}

const TRIES = 3;
/** Stands in for an image that is not built yet, so everything around it can be read. */
function notBuilt({ sourceConfig }: ApplicationEntity): string {
  const { subPath } = sourceConfig as { subPath?: string };
  const name = ['not-built', subPath?.toLowerCase()].filter(Boolean).join('/');
  return `registry.invalid/${name}:none`;
}

/**
 * Makes one stack out of another: a snapshot of the source, what its copy will
 * be, and the check on what is about to run. A temporary instance and a
 * permanent copy go through the same steps. Nothing is created here.
 */
@Injectable()
export class StackCopyService {
  constructor(
    private readonly reader: StackCopyReader,
    private readonly stacks: StacksService,
    private readonly access: ApplicationAccessService,
    private readonly encryption: EncryptionService,
    private readonly generator: ApplicationManifestGeneratorService,
    private readonly secrets: CatalogSecretGeneratorService,
    private readonly poolers: DbPoolerService,
    private readonly place?: InstancePlaceService,
  ) {}

  /** Of the stack, or of one of its instances. Refuses while a component is between two versions. */
  async photograph(
    stackId: string,
    instanceId?: string,
  ): Promise<StackSnapshot> {
    let moving: string[] = [];
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const rows = await this.reader.rows(stackId, instanceId);
      moving = movingIn(rows);
      if (!moving.length)
        return photograph(rows, (sealed) => this.open(sealed));
      if (attempt < TRIES - 1) await this.pause();
    }
    throw stackChanging(moving);
  }

  /** The only form a snapshot is stored in: it has no secret, but it says a lot about the source. */
  seal(snapshot: StackSnapshot): string {
    return this.encryption.encrypt(JSON.stringify(snapshot));
  }

  unseal(sealed: string): StackSnapshot {
    return snapshotFrom(this.encryption.decrypt(sealed));
  }

  async remap(
    snapshot: StackSnapshot,
    { destination, versions = [], answers = {} }: CopyRequest,
  ): Promise<CopyRemap> {
    const [builds, world] = await Promise.all([
      versions.length ? this.reader.builds(snapshot) : [],
      this.reader.world(snapshot, destination),
    ]);
    const choice = chooseVersions(snapshot, versions, builds);
    const remap = remapStack(
      snapshot,
      destination,
      choice.versions,
      world,
      answers,
    );
    remap.refused.push(...choice.refused);
    return remap;
  }

  /** What a copy will be where it was asked for, and why it cannot be made there. */
  async remapAt(
    snapshot: StackSnapshot,
    request: CopyRequest,
    { originKey, requestedBy }: CopyAsker,
  ): Promise<CopyRemap> {
    const { destination } = request;
    if (destination.kind !== 'instance' || !this.place) {
      return this.remap(snapshot, request);
    }
    const { addresses, refused, notes } = await this.place.addressesFor(
      snapshot,
      destination,
      originKey,
    );
    const remap = await this.remap(snapshot, {
      ...request,
      destination: { ...destination, addresses },
    });
    const found = await this.place.check(snapshot, remap, requestedBy);
    return {
      ...remap,
      refused: [...refused, ...found.refused, ...remap.refused],
      notes: [...remap.notes, ...notes, ...found.notes],
    };
  }

  /** Refuses other versions the cluster of an instance cannot download or run. */
  async assertRunThere(
    snapshot: StackSnapshot,
    versions: ChosenVersion[],
    {
      clusterId,
      requestedBy,
    }: { clusterId: string; requestedBy?: string | null },
  ): Promise<void> {
    const components = snapshot.components.flatMap((source) => {
      const version = versions.find(
        (v) => v.applicationId === source.applicationId,
      );
      return version ? [{ source, version }] : [];
    });
    const found = await this.place?.imagesFor(
      snapshot,
      { components, destination: { clusterId } },
      requestedBy ?? null,
    );
    if (found?.refused.length) throw stackCopyRefused(found.refused);
  }

  /**
   * The rows of the copy, with secrets of its own drawn now. Asked twice it
   * gives other ids and other secrets, so whoever creates them saves them all
   * at once and goes by what was saved.
   */
  async settle(
    snapshot: StackSnapshot,
    remap: CopyRemap,
  ): Promise<CopiedStack> {
    assertPossible(remap);
    return settleCopy(snapshot, remap, {
      ...(await this.tools(snapshot, remap)),
      secrets: this.secrets,
    });
  }

  /** What Flui is about to apply for a component of the copy. */
  manifestsOf({
    application,
    jobs,
    component,
  }: CopiedComponent): CopyManifests {
    const image = application.imageRef ? undefined : notBuilt(application);
    const generated: GeneratedManifest[] = [
      ...this.generator.generateForDockerImage(application, undefined, image),
      ...this.generator.generatePooler(application),
      ...jobs.map((job) =>
        this.generator.generateCronJob(
          application,
          {
            name: job.resourceName,
            displayName: job.name,
            schedule: job.schedule,
            command: job.command,
            timezone: job.timezone ?? undefined,
            concurrencyPolicy: job.concurrencyPolicy as 'Forbid',
            suspend: !job.enabled,
          },
          undefined,
          image,
        ),
      ),
    ];
    return {
      component: component.source.label,
      yaml: generated.map((m) => m.yaml),
      files: (application.configFiles ?? []).map((f) => f.path),
    };
  }

  /** Every reference to the source left in what is about to be applied. */
  async referencesIn(
    snapshot: StackSnapshot,
    remap: CopyRemap,
    manifests: CopyManifests[],
    /** Other applications are named only to whoever may read them. */
    user?: AuthenticatedUser,
  ): Promise<CopyRefusal[]> {
    const { destination } = remap;
    const [others, servers] = await Promise.all([
      this.reader.others(snapshot, [
        snapshot.source.clusterId,
        destination.clusterId,
      ]),
      this.reader.servers(),
    ]);
    const slugs = [...remap.components, ...remap.installs].map((c) => c.slug);
    const readable = new Set(
      user
        ? (await this.access.filterReadable(user, others)).map((a) => a.id)
        : [],
    );
    return detectReferences(manifests, {
      source: snapshot.names,
      others: others
        .filter((a) => !slugs.includes(a.slug))
        .map(({ id, name, slug, k8sNamespace }) => ({
          id,
          label: name,
          name,
          slug,
          namespace: k8sNamespace,
          readable: readable.has(id),
        })),
      own: { namespace: destination.namespace, slugs },
      shared: [
        ...remap.shared,
        ...snapshot.shared.filter(
          (d) =>
            d.onCopy === SharedDependencyOnCopy.SHARE &&
            d.application?.clusterId === destination.clusterId,
        ),
      ].flatMap(({ name, application }) =>
        application ? [{ name, ...pick(application) }] : [],
      ),
      sharedHosts: remap.shared.flatMap(({ address }) => {
        const host = address && hostOf(address);
        return host ? [host] : [];
      }),
      servers,
    });
  }

  /** Last thing before anything is applied: throws when a reference to the source is left. */
  async assertClean(
    snapshot: StackSnapshot,
    remap: CopyRemap,
    manifests: CopyManifests[],
  ): Promise<void> {
    const refused = await this.referencesIn(snapshot, remap, manifests);
    if (refused.length) throw stackCopyRefused(refused);
  }

  /** What a copy would be, for whoever is about to ask for it. Nothing is made or drawn. */
  async plan(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    request: CopyRequest & { instanceId?: string; originKey?: string },
  ): Promise<StackCopyPlanDto> {
    const { snapshot, remap } = await this.foresee(
      user,
      projectId,
      stackId,
      request,
    );
    return copyPlanDto(snapshot, remap);
  }

  /** The same, for whoever has more to say about it. */
  async foresee(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    request: CopyRequest & {
      instanceId?: string;
      originKey?: string;
      /** The keys of the original it may be given. */
      carries?: CarriedKey[];
    },
  ): Promise<{ snapshot: StackSnapshot; remap: CopyRemap; left: string[] }> {
    const { destination } = request;
    await this.openForCopy(user, projectId, stackId);
    await this.access.assertCanInProject(user, IAM_PERMISSION.APP_CREATE, {
      projectId: destination.projectId,
      clusterId: destination.clusterId,
      ...(destination.kind === 'instance' ? { instance: {} } : {}),
    });
    await this.assertMayUse(user, destination.dependencyChoices);
    const { snapshot, answers, left } = this.takenBy(
      request.fork,
      await this.photograph(stackId, request.instanceId),
      request.answers,
    );
    const asked = { ...request, answers };
    const remap = await this.remapAt(snapshot, asked, {
      originKey: request.originKey,
      requestedBy: ownerUserIdFor(user.userId),
    });
    remap.refused.push(...keysOfOriginal(remap, request.carries));
    return {
      snapshot,
      remap: await this.rehearse(snapshot, remap, user),
      left,
    };
  }

  /** What may go into the copy, and what is answered for the rest. */
  takenBy(
    fork: ForkCopy | undefined,
    snapshot: StackSnapshot,
    answers: CopyAnswers = {},
  ): ReturnType<typeof forkSnapshot> {
    return fork
      ? forkSnapshot(snapshot, fork, answers)
      : { snapshot, answers, left: [] };
  }

  /** The stack, for whoever may take all of it. */
  async openForCopy(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ): Promise<Pick<StackResponseDto, 'id' | 'instanceDefaults'>> {
    const stack = await this.stacks.get(user, projectId, stackId);
    if (!stack.saved) {
      throw stackConflict(
        STACK_NOT_SAVED_CODE,
        'Save this stack before making a copy of it.',
      );
    }
    if (stack.cloning) throw stackCloning(stack.name);
    if (stack.partial) {
      throw new ForbiddenException(
        'You cannot read every application of this stack, so you cannot copy it.',
      );
    }
    return stack;
  }

  /** An application is only chosen by whoever may read it, and is otherwise not there. */
  async assertMayUse(
    user: AuthenticatedUser,
    choices: StackInstanceDependencyChoice[] | null | undefined,
  ): Promise<void> {
    const ids = (choices ?? []).flatMap((c) => c.applicationId ?? []);
    if (!ids.length) return;
    const readable = await this.access.filterReadable(
      user,
      await this.reader.applications(ids),
    );
    const missing = choices.find(
      (c) => c.applicationId && !readable.some((a) => a.id === c.applicationId),
    );
    if (missing) {
      throw new NotFoundException(
        `The application chosen for "${missing.name}" was not found.`,
      );
    }
  }

  /** The whole copy with made-up secrets, to find now what would be refused later. */
  async rehearse(
    snapshot: StackSnapshot,
    remap: CopyRemap,
    user?: AuthenticatedUser,
  ): Promise<CopyRemap> {
    if (remap.refused.length) return remap;
    const copied = settleCopy(snapshot, remap, {
      ...(await this.tools(snapshot, remap)),
      secrets: {
        generate: (length) => 'x'.repeat(length),
        rsaPrivateKey: () => 'key',
        certificate: () => 'certificate',
        bcrypt: () => 'hash',
      },
    });
    const manifests: CopyManifests[] = [];
    const refused: CopyRefusal[] = [];
    for (const component of copied.components) {
      try {
        manifests.push(this.manifestsOf(component));
      } catch {
        refused.push({
          component: component.component.source.label,
          field: null,
          reason:
            'One of its settings is not valid any more, so it could not be deployed again. Deploy the original to see which one.',
        });
      }
    }
    refused.push(
      ...(await this.referencesIn(snapshot, remap, manifests, user)),
    );
    return { ...remap, refused };
  }

  private async tools(
    snapshot: StackSnapshot,
    remap: CopyRemap,
  ): Promise<Omit<SettleTools, 'secrets'>> {
    const carried = remap.components.some((c) =>
      c.variables.some((v) => v.answer?.use === 'source'),
    );
    const source = carried ? await this.sourceNow(snapshot) : [];
    return {
      seal: (value) => this.encryption.encrypt(value),
      newPooler: (mode) => this.poolers.newSpec(mode),
      read: (applicationId, name) => {
        const v = source
          .find((a) => a.id === applicationId)
          ?.env.find((e) => e.name === name);
        if (!v || v.pending || v.externalSecretRef) return null;
        return v.secret ? this.open(v.value) : v.value;
      },
    };
  }

  private async sourceNow({
    source: { stackId, instanceId, name },
  }: StackSnapshot): Promise<ApplicationEntity[]> {
    try {
      const rows = await this.reader.rows(stackId, instanceId ?? undefined);
      return rows.apps;
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      throw stackCopyRefused([
        {
          component: name,
          field: null,
          reason:
            'The original no longer exists, so its values cannot be taken along. Give the copy values of its own.',
        },
      ]);
    }
  }

  private open(sealed: string): string | null {
    try {
      return this.encryption.decrypt(sealed);
    } catch {
      return null;
    }
  }

  protected pause(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

export function assertPossible(remap: CopyRemap): void {
  if (remap.refused.length) throw stackCopyRefused(remap.refused);
  const unanswered = remap.toConfirm.filter((c) => c.required);
  if (unanswered.length) {
    throw stackCopyRefused(
      unanswered.map(({ component, field }) => ({
        component,
        field,
        reason:
          'It holds an address outside the stack. Say that the copy may use it too.',
      })),
    );
  }
  if (remap.clashes.length) {
    throw stackCopyRefused(
      remap.clashes.map((clash) => ({
        component: 'the copy',
        field: null,
        reason: `The ${clash} is already in use.`,
      })),
    );
  }
}

const pick = ({
  slug,
  namespace,
  ports,
}: {
  slug: string;
  namespace: string;
  ports: number[];
}) => ({ slug, namespace, ports });
