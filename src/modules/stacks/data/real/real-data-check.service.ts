import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../../applications/services/application-access.service';
import type { InitStep } from '../../../applications/utils/application-init.util';
import { ownerUserIdFor } from '../../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { ClusterEntity } from '../../../infrastructure/clusters/entities/cluster.entity';
import type { EgressPolicy } from '../../../infrastructure/egress/egress-policy.core';
import { IAM_PERMISSION } from '../../../iam/constants/iam-permissions';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import type { CarriedKey } from '../../core/copy-keys.core';
import type { ChosenVersion } from '../../core/copy-versions.core';
import {
  DataKey,
  DataKeyUse,
  dataKeysOf,
  otherNewSecretsOf,
  factsOf,
} from '../../core/data-keys.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../../core/stack-snapshot.core';
import type { StackInstanceDependencyChoice } from '../../entities/stack-instance.entity';
import { CannotGoOnError } from '../../executor/executor-errors';
import { InstanceSpaceService } from '../../services/instance-space.service';
import { stackCopyRefused } from '../../stack-errors';
import type { EngineFacts } from './engines/engine-copy';
import { brokerOf, readsOriginal } from '../definitions/definitions.core';
import {
  StepPlan,
  dataOf,
  holdsData,
  occasionIn,
  sharedBy,
  workedOnBy,
} from '../instance-data.core';
import { ROOM_MINUTES } from '../step-job.core';
import { StepPlansService } from '../step-plans.service';
import {
  ONLY_BACKUPS_TRAVEL,
  allOf,
  fromAway,
  keysOfTaken,
  settledIn,
  takenIn,
  whyNoChoice,
  whyNotSaid,
  whyNotWhole,
} from './data-choice.core';
import {
  anonymizedIn,
  copiedIn,
  copiesVolumes,
  engineCopyOf,
  engineNameOf,
  inMemoryOnly,
  loadsBackups,
  uncovered,
  whyNeverCopied,
} from './engines/engines.core';
import {
  ForeseenStop,
  StopCheck,
  USUAL_CLOSING_SECONDS,
  stopFor,
} from './original-stop.core';
import { OriginalStopCheckService } from './original-stop-check.service';
import { isStoppedForIt } from './original-stop.service';
import { outsideServicesIn } from './outside-services.core';
import { RealCopyService, notSearched } from './real-copy.service';
import {
  type BackupFacts,
  BackupDataService,
  type FilledBy,
} from './backup-data.service';
import type { ArchiveWay } from '../restored/archive-way.service';
import type { CopyFacts } from './copy-scripts.core';
import { TAKES_BACKUPS } from './asking-person.service';
import { emptyNotes, type Offered, offerOf } from './offers.core';
import {
  AskedKey,
  AskedRealData,
  DataChoice,
  ForeseenRealData,
  type NoNewBackup,
  momentLabel,
  roomNeeded,
  volumeBytesOf,
  whyNoRoom,
} from './real-data.core';

export interface RealDataAsk {
  /** What was typed to confirm it. */
  confirm?: string;
  withoutAnonymization?: boolean;
  uncheckedBackups?: boolean;
  dataKeys?: AskedKey[];
  /** What to copy and what to start empty. One left out is left to Flui. */
  databases?: DataChoice[];
  /** The minutes the original may be stopped for, as the plan said them. */
  stopOriginal?: number;
  /** The key the request came with. */
  keyId?: string;
}

/** Where the data goes, and what will run on it. */
export interface RealDataTarget {
  snapshot: StackSnapshot;
  versions: ChosenVersion[];
  projectId: string;
  clusterId: string;
  dependencyChoices?: StackInstanceDependencyChoice[] | null;
  /** A permanent copy: the network it runs in is that of its project, and stays open. */
  permanent?: true;
  /** Of one that is there already: its keys were settled when it was made. */
  made?: { applications: ApplicationEntity[]; carries: CarriedKey[] };
}

const NOT_ISOLATED =
  'The servers of this cluster are not confirmed to keep applications on the same server apart over IPv6, so real data is not copied into a temporary instance there. Turn on server isolation for the cluster, wait until every server reports it, then try again.';
const MAY_BE_REACHED =
  'The servers of this cluster are not confirmed to keep applications on the same server apart over IPv6. While the data is copied and prepared, another application on the same server may reach the databases of the copy that way, if it knows their address and password. Turn on server isolation for the cluster first to rule it out.';
const MAY_NOT_TAKE: NoNewBackup = {
  code: 'not_allowed',
  reason:
    'You may not have this database backed up: that needs the right to change it. Choose a backup that is there already, or ask somebody who may.',
};
const LEADS_BACK =
  'Its files say where the database of the original is, with the password, and a command run there by hand would use it. A permanent copy is not kept apart from the original, so its files are not copied there. Start them empty, or copy them into a temporary instance.';
const VARIABLE = /^[A-Za-z_]\w*$/;

/**
 * Whether the data of the original can go into an instance, and what would
 * become of it. Every refusal that can be known is found here, before
 * anything is made, stopped or read.
 */
@Injectable()
export class RealDataCheckService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly access: ApplicationAccessService,
    private readonly plans: StepPlansService,
    private readonly copies: RealCopyService,
    private readonly space: InstanceSpaceService,
    private readonly encryption: EncryptionService,
    private readonly backups: BackupDataService,
    private readonly stops: OriginalStopCheckService,
  ) {}

  /** What is recorded of the request, or why it is refused. */
  async admit(
    user: AuthenticatedUser,
    target: RealDataTarget,
    ask: RealDataAsk,
  ): Promise<AskedRealData> {
    const { name } = target.snapshot.source;
    const wanted = wantedIn(target, ask);
    const sources = await this.assertMay(user, target, wanted);
    const stopped = ask.stopOriginal !== undefined;
    for (const app of stopped ? sources.filter(isStoppedForIt) : []) {
      await this.access.assertCan(user, IAM_PERMISSION.SCALE_EXECUTE, app);
    }
    // Also of what is left to Flui, which on another cluster is a backup.
    const partly =
      whyNotWhole(target.snapshot, ask.databases) ??
      whyNotWhole(target.snapshot, wanted);
    if (partly) throw new BadRequestException(partly);
    const unsaid = whyNotSaid(target.snapshot, wanted, { stopped });
    if (unsaid) throw new BadRequestException(unsaid);
    if (ask.confirm?.trim() !== name) {
      throw new BadRequestException(
        `This copies real data. Type the name of the stack it comes from, ${name}, to confirm it.`,
      );
    }
    const { choices, refused, notAnonymized, uncheckedBackups, keys, stop } =
      await this.foresee(user, target, ask);
    if (!ask.withoutAnonymization) {
      refused.push(
        ...notAnonymized.map((component) => ({
          component,
          field: null,
          reason:
            'No step of a flui.yaml is declared as anonymizing its data. Add `anonymizes: true` to the one that does, with a `verify` and only `restored` in `on`, or confirm on purpose that its data may be used as it is.',
        })),
      );
    }
    if (!ask.uncheckedBackups) {
      refused.push(
        ...uncheckedBackups.map((component) => ({
          component,
          field: null,
          reason: `Whether this backup fits cannot be told before it is loaded${target.made ? ', and what is in this copy now is removed first' : ''}. Choose another one, or confirm on purpose, with \`uncheckedBackups\`, that it is tried all the same.`,
        })),
      );
    }
    const notStopped =
      stopped && !refused.length && whyNotStopped(stop, ask.stopOriginal);
    if (notStopped) {
      refused.push({ component: name, field: null, reason: notStopped });
    }
    if (refused.length) throw stackCopyRefused(refused);
    const reencrypt = (ask.dataKeys ?? [])
      .filter((k) => k.use === 'reencrypt')
      .map(({ component, variable }) => ({ component, variable }));
    return {
      by: ownerUserIdFor(user.userId),
      ...(ask.keyId ? { keyId: ask.keyId } : {}),
      confirmation: ask.confirm.trim(),
      at: new Date().toISOString(),
      databases: choices.map(
        ({
          engine,
          confirm,
          origins,
          backups,
          moments,
          noBackups,
          newBackup,
          ...choice
        }) => choice,
      ),
      ...(notAnonymized.length ? { withoutAnonymization: true } : {}),
      ...(uncheckedBackups.length ? { uncheckedBackups: true } : {}),
      ...(keys.some((k) => k.use === 'original') || target.made?.carries.length
        ? { carriesKeys: true }
        : {}),
      ...(reencrypt.length ? { reencrypt } : {}),
      ...(stopped ? { stopOriginal: { minutes: stop.minutes } } : {}),
    };
  }

  async foresee(
    user: AuthenticatedUser,
    target: RealDataTarget,
    ask: RealDataAsk = {},
  ): Promise<ForeseenRealData> {
    const { snapshot, clusterId } = target;
    const isAway = clusterId !== snapshot.source.clusterId;
    const wanted = wantedIn(target, ask);
    const sources = await this.assertMay(user, target, wanted);
    const choices = settledIn(snapshot, wanted);
    const offered = await this.offeredTo(user, target, sources);
    const databases = takenIn(snapshot, wanted);
    const foreseen: ForeseenRealData = {
      choices: choices.map(({ component, because: _, holds, ...choice }) => ({
        ...choice,
        component: component.label,
        engine: engineNameOf(component),
        confirm: holds ?? null,
        ...offerOf(component, isAway, offered.get(component.applicationId)),
      })),
      databases: [],
      startsEmpty: snapshot.components
        .filter((c) => holdsData(c) && !databases.includes(c))
        .map((c) => c.label),
      keys: [],
      notAnonymized: [],
      uncheckedBackups: [],
      stop: null,
      refused: [],
      notes: [],
    };
    const { refused } = foreseen;
    const refuse = (component: string, reason: string, field?: string) =>
      refused.push({ component, field: field ?? null, reason });
    foreseen.notes.push(...emptyNotes(choices, isAway));
    if (!databases.length) {
      refuse(
        snapshot.source.name,
        'Everything of it would start empty, so nothing would be copied. Choose what to copy, or ask for a copy without the data of the original.',
      );
      return foreseen;
    }
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const isolated = await this.space.isIsolated(clusterId, kubeconfig);
    if (!isolated && !target.permanent) {
      refuse(cluster.name, NOT_ISOLATED);
      return foreseen;
    }
    if (!isolated) foreseen.notes.push(MAY_BE_REACHED);
    const original = isAway
      ? await this.kubeconfigThere(snapshot.source.clusterId)
      : kubeconfig;

    const plans = await this.plansOf(target, sources, refuse);
    const checks = anonymizedIn(snapshot, plans, databases);
    for (const component of databases) {
      const { connection } = factsOf(component, snapshot) ?? {};
      if (!connection || !target.permanent) continue;
      refuse(component.label, LEADS_BACK);
    }
    foreseen.notAnonymized = uncovered(snapshot, plans, databases).map(
      (c) => c.label,
    );
    const copied: Array<{ bytes: number; again?: number }> = [];
    for (const component of databases) {
      const source = sources.find((a) => a.id === component.applicationId);
      const by = checks.get(component.applicationId) ?? [];
      const choice = foreseen.choices.find(
        (c) => c.component === component.label,
      );
      const roomBytes = volumeBytesOf(volumesOf(component, target));
      const facts = await asRefusal(component, refuse, async () => {
        if (isAway && choice.from !== 'backup') {
          throw new CannotGoOnError(ONLY_BACKUPS_TRAVEL);
        }
        const { label } = component;
        const into: FilledBy = {
          image: imageOf(component, target),
          roomBytes,
          isMeasurable: this.copies.isMeasurable(
            madeOf(component, target.made?.applications) ?? source,
          ),
          isAway,
        };
        const look = (): Promise<
          CopyFacts & Partial<BackupFacts & Pick<EngineFacts, 'takes'>>
        > => {
          if (choice.from !== 'backup') {
            return this.copies.look(kubeconfig, source, label, snapshot);
          }
          if (choice.fresh) {
            return this.backups.lookAtNew(
              original,
              source,
              label,
              into,
              snapshot,
            );
          }
          return this.backups.look(
            original,
            source,
            choice,
            label,
            into,
            {
              asked: { by: ownerUserIdFor(user.userId), keyId: ask.keyId },
              to: { projectId: target.projectId, clusterId },
            },
            snapshot,
          );
        };
        const facts = await look();
        if (isAway) {
          const { destinationId } = facts;
          const way = await this.backups.wayTo(kubeconfig, { destinationId });
          facts.notes.push(
            [wayInWords(way), despiteRule(way, cluster.egressPolicy)]
              .filter(Boolean)
              .join(' '),
          );
        }
        const full = facts.takes ? null : whyNoRoom(facts.bytes, roomBytes);
        if (full) {
          throw new CannotGoOnError(
            facts.isMeasured === false
              ? `This backup does not say how much it holds. The original takes ${full} Choose a backup that says it, or give the database of the original a bigger volume first.`
              : `Its data takes ${full} Give the database of the original a bigger volume first.`,
          );
        }
        if (copiesVolumes(source)) {
          const { hidden, words, left } = await this.copies.searchedFor(
            kubeconfig,
            source,
            sources,
            ({ id }) =>
              snapshot.components.find((c) => c.applicationId === id).label,
          );
          if (hidden.length && target.permanent) {
            throw new CannotGoOnError(notSearched(hidden));
          }
          if (left.length) {
            foreseen.notes.push(
              `"${component.label}": these are marked as secret, but Flui takes them for the name of a user or of a place and does not look for them in its files: ${left.join('; ')}.`,
            );
          }
          if (words.length && target.permanent) {
            foreseen.notes.push(
              `"${component.label}": its files are not kept if a secret of the original is found in them, and what is an ordinary word may be there for another reason: ${words.join('; ')}. Take the mark of a secret off those that are none first, or give them another value.`,
            );
          }
          if (hidden.length) {
            foreseen.notes.push(
              `"${component.label}": Flui cannot look in its files for all the passwords of the original, so it will not tell if these are there: ${hidden.join('; ')}.`,
            );
          }
        }
        if (facts.own && !signsInItself(component, snapshot, facts.database)) {
          throw new CannotGoOnError(
            `Its data is in "${facts.database}", a database the application made by itself, and Flui does not know how the copy signs in to it.`,
          );
        }
        return facts;
      });
      if (!facts) continue;
      const { chosen } = facts;
      if (chosen) Object.assign(choice, chosen);
      copied.push(facts);
      foreseen.databases.push({
        name: component.label,
        engine: engineNameOf(component),
        database: facts.database,
        version: facts.major,
        tables: facts.tables,
        bytes: facts.bytes,
        neededBytes: facts.takes ?? roomNeeded(facts.bytes),
        roomBytes,
        anonymizedBy: by.map((c) => `${c.step} of "${c.component}"`),
        backup: chosen
          ? {
              artifactId: chosen.artifactId,
              takenAt: chosen.takenAt,
              dataAt: chosen.at ?? chosen.takenAt,
            }
          : null,
      });
      const notes = [...(facts.notes ?? [])];
      if (facts.isUnchecked) {
        foreseen.uncheckedBackups.push(component.label);
        notes.push(
          `nobody can tell whether it fits before it is loaded. If it does not, the load is stopped and this database is left without data.${target.made ? ' Even so, what is in this copy now is removed first, and does not come back.' : ''}`,
        );
      }
      for (const note of notes) {
        foreseen.notes.push(`"${component.label}": ${note}`);
      }
      if (facts.leftOut.length) {
        foreseen.notes.push(
          `"${component.label}": only the database "${facts.database}" is copied. These of the same server are not: ${facts.leftOut.join(', ')}.`,
        );
      }
    }
    const stopped = sources.filter(isStoppedForIt);
    const stop = [
      snapshot.components
        .filter((c) => stopped.some((a) => a.id === c.applicationId))
        .map((c) => c.label),
      copied,
      choices.flatMap(({ component, use, from }) =>
        use === 'copy' && from === 'backup' ? [component.label] : [],
      ),
    ] as const;
    foreseen.stop = stopFor(...stop);
    if (foreseen.stop.possible) {
      const own = target.made?.applications[0];
      foreseen.stop = stopFor(
        ...stop,
        (await this.whoMayNotStop(user, stopped)) ??
          (await this.stops.foresee(
            kubeconfig,
            snapshot.source.stackId,
            stopped,
            own?.stackInstanceId ?? own?.stackId ?? null,
          )),
      );
    }
    const keys = keysOfTaken(snapshot, databases);
    foreseen.keys = this.keysOf(
      target,
      ask,
      keys,
      databases,
      sources,
      plans,
      refuse,
    );
    for (const { component, variable } of target.made?.carries ?? []) {
      if (keys.some((k) => isFor({ component, variable })(k))) continue;
      foreseen.notes.push(
        `The copy keeps the ${variable} of "${component}" of the original, which it was given when it was made: whoever reads the copy can read what it protects. It keeps it until it is removed, though what it is for starts empty now.`,
      );
    }
    foreseen.notes.push(...skippedIn(snapshot, plans, databases));
    for (const component of snapshot.components) {
      const { copied, address } = factsOf(component, snapshot) ?? {};
      const own = dataOf(component, snapshot);
      if (!own.some((c) => databases.includes(c))) continue;
      if (copied) foreseen.notes.push(`"${component.label}": ${copied}`);
      if (address && target.permanent) {
        foreseen.notes.push(
          `"${component.label}": its data says that it answers where the original does, and whoever signs in there signs in to the original. As soon as the copy has an address, and before anybody uses it, put this in ${address.variable}, ahead of anything it holds already: ${address.settings.map((s) => address.write(s, 'https://<its address>')).join(' ')}`,
        );
      }
    }
    const dumped = databases.some(
      (c) =>
        !engineCopyOf(sources.find((a) => a.id === c.applicationId)) &&
        !foreseen.choices.some(
          (d) => d.component === c.label && d.from === 'backup',
        ),
    );
    foreseen.notes.push(...momentsIn(foreseen, snapshot));
    foreseen.notes.push(
      ...notesFor(target, foreseen, dumped, cluster.autoscalingEnabled),
    );
    return foreseen;
  }

  private async whoMayNotStop(
    user: AuthenticatedUser,
    stopped: ApplicationEntity[],
  ): Promise<StopCheck | null> {
    for (const app of stopped) {
      if (await this.access.can(user, IAM_PERMISSION.SCALE_EXECUTE, app)) {
        continue;
      }
      return {
        inTheWay: {
          why: `You may not stop "${app.componentName ?? app.name}". Ask somebody who may to make this copy.`,
        },
        closingSeconds: USUAL_CLOSING_SECONDS,
        notes: [],
      };
    }
    return null;
  }

  /** Asked before anything is said about the data: a person, who may copy all of it. */
  async assertMay(
    user: AuthenticatedUser,
    { snapshot, projectId, clusterId, permanent }: RealDataTarget,
    asked?: DataChoice[],
  ): Promise<ApplicationEntity[]> {
    assertPerson(user);
    if (!copiedIn(snapshot).length) {
      throw stackCopyRefused([
        {
          component: snapshot.source.name,
          field: null,
          reason:
            'It has no data with a volume of its own that Flui can copy while it runs.',
        },
      ]);
    }
    const wrong = whyNoChoice(snapshot, asked);
    if (wrong) throw new BadRequestException(wrong);
    const sources = await this.applications.find({
      where: {
        id: In(snapshot.components.map((c) => c.applicationId)),
        deletedAt: IsNull(),
      },
    });
    const gone = snapshot.components.find(
      (c) => !sources.some((a) => a.id === c.applicationId),
    );
    if (gone) {
      throw stackCopyRefused([
        {
          component: gone.label,
          field: null,
          reason: 'It no longer exists in the original.',
        },
      ]);
    }
    // With nothing to copy it is still told what could be, to who may copy it.
    const reads = readIn(
      snapshot,
      takenIn(snapshot, asked).length ? asked : allOf(snapshot),
    );
    await this.access.assertCanCopyData(
      user,
      sources.filter((a) => reads.has(a.id)),
      { projectId, clusterId, ...(permanent ? {} : { instance: {} }) },
    );
    for (const { component } of settledIn(snapshot, asked).filter(
      (c) => c.fresh,
    )) {
      const source = sources.find((a) => a.id === component.applicationId);
      await this.access.assertCan(user, TAKES_BACKUPS, source);
    }
    return sources;
  }

  /**
   * Asked before what was saved of it is put back, which needs nothing of the
   * original: what is gone meanwhile only has nobody of its own to ask about.
   * `copied` are the applications of the instance the saved copy had filled.
   */
  async assertMayPutBack(
    user: AuthenticatedUser,
    snapshot: StackSnapshot,
    { id, ...place }: { id: string; projectId: string; clusterId: string },
    copied: string[],
  ): Promise<void> {
    assertPerson(user);
    const members = await this.applications.find({
      where: { stackInstanceId: id, id: In(copied) },
      select: { id: true, componentName: true },
    });
    const filled = snapshot.components.filter((c) =>
      members.some((m) => m.componentName === c.name),
    );
    const all = allOf(snapshot);
    // One that is not among those Flui copies now would be asked about by nobody.
    const isKnown =
      filled.length > 0 &&
      filled.length === copied.length &&
      filled.every((c) => all.some((a) => a.component === c.label));
    const asked = all.map(
      ({ component }): DataChoice => ({
        component,
        use: filled.some((c) => c.label === component) ? 'copy' : 'empty',
      }),
    );
    const reads = [...readIn(snapshot, isKnown ? asked : all)];
    const known = await this.applications.find({ where: { id: In(reads) } });
    if (known.length) {
      await this.access.assertCanCopyData(user, known, {
        ...place,
        instance: {},
      });
    }
    if (known.length < reads.length) {
      await this.access.assertCanInProject(
        user,
        IAM_PERMISSION.DATA_COPY,
        place,
      );
    }
  }

  /** Null when nothing can be asked there: a backup is read without its original. */
  private async kubeconfigThere(clusterId: string): Promise<string | null> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    return cluster?.kubeconfigEncrypted
      ? this.encryption.decrypt(cluster.kubeconfigEncrypted)
      : null;
  }

  /** By the application of the original. That there are backups is said only to who may copy what is in them. */
  private async offeredTo(
    user: AuthenticatedUser,
    { snapshot, projectId, clusterId, permanent }: RealDataTarget,
    sources: ApplicationEntity[],
  ): Promise<Map<string, Offered>> {
    const to = {
      projectId,
      clusterId,
      ...(permanent ? {} : { instance: {} }),
    };
    const offered = new Map<string, Offered>();
    for (const { applicationId: id } of copiedIn(snapshot).filter(
      loadsBackups,
    )) {
      const source = sources.find((a) => a.id === id);
      if (
        !(await isAllowed(this.access.assertCanCopyData(user, [source], to)))
      ) {
        continue;
      }
      offered.set(id, {
        backups: await this.backups.offered(id),
        whyNoNew: await this.whyNoNew(user, source, clusterId),
      });
    }
    return offered;
  }

  /** The same that would refuse it, asked before anybody asks for one. */
  private async whyNoNew(
    user: AuthenticatedUser,
    source: ApplicationEntity,
    clusterId: string,
  ): Promise<NoNewBackup | null> {
    if (
      !(await isAllowed(this.access.assertCan(user, TAKES_BACKUPS, source)))
    ) {
      return MAY_NOT_TAKE;
    }
    const isReachable =
      clusterId === source.clusterId ||
      !!(await this.kubeconfigThere(source.clusterId));
    return this.backups.whyNoNew(source, isReachable);
  }

  private async plansOf(
    { snapshot, versions, dependencyChoices }: RealDataTarget,
    sources: ApplicationEntity[],
    refuse: (component: string, reason: string) => void,
  ): Promise<Map<string, StepPlan>> {
    const plans = new Map<string, StepPlan>();
    for (const component of snapshot.components) {
      const version = versions.find(
        (v) => v.applicationId === component.applicationId,
      );
      if (!version?.image) continue;
      const plan = await asRefusal(component, refuse, () =>
        this.plans.planOf(
          sources.find((a) => a.id === component.applicationId),
          component,
          version,
          snapshot,
          dependencyChoices,
        ),
      );
      if (plan) plans.set(component.applicationId, plan);
    }
    return plans;
  }

  private keysOf(
    { snapshot, made }: RealDataTarget,
    { dataKeys = [] }: RealDataAsk,
    known: DataKey[],
    taken: SnapshotComponent[],
    sources: ApplicationEntity[],
    plans: Map<string, StepPlan>,
    refuse: (component: string, reason: string, field?: string) => void,
  ): ForeseenRealData['keys'] {
    for (const asked of dataKeys) {
      if (known.some(isFor(asked))) continue;
      const ofEmpty = dataKeysOf(snapshot).some(isFor(asked));
      if (ofEmpty && asked.use === 'new') continue;
      refuse(
        asked.component,
        ofEmpty
          ? 'What it protects starts empty in the copy, so the copy needs no key of the original.'
          : 'It is not a variable that holds a key of the data, as far as Flui can tell.',
        `variable ${asked.variable}`,
      );
    }
    return known.map((key) => {
      const carried = made?.carries.some((c) => isFor(c)(key));
      const settled: DataKeyUse = carried ? 'original' : 'new';
      const use = dataKeys.find((asked) => isFor(asked)(key))?.use ?? settled;
      const field = `variable ${key.variable}`;
      if (made && use !== settled && !(use === 'reencrypt' && !carried)) {
        refuse(
          key.component,
          carried
            ? 'This copy was made with the key of the original. Make a new one to have another.'
            : 'This copy was made with a key of its own. Make a new one to use that of the original.',
          field,
        );
      }
      if (use === 'reencrypt') {
        const component = snapshot.components.find(
          (c) => c.applicationId === key.applicationId,
        );
        const plan = plans.get(key.applicationId);
        const steps = restoredBy(snapshot, component, plan, taken);
        const why = whyNotAgain(key, sources, steps);
        if (why) refuse(key.component, why, field);
      }
      return { ...key, use };
    });
  }
}

const wantedIn = (
  { snapshot, clusterId }: RealDataTarget,
  { databases }: RealDataAsk,
): DataChoice[] | undefined =>
  clusterId === snapshot.source.clusterId
    ? databases
    : fromAway(snapshot, databases);

/** Said before anybody says yes: it is more than the storage of the backup when that is on the internet. */
const wayInWords = ({ host, port, only }: ArchiveWay): string =>
  `it is read from ${host} by a job on the cluster of the copy, in a space of its own that is removed when it is over. Meanwhile that job can reach ${only ? 'that storage and nothing else outside' : `every address on the internet on port ${port}, because the ones of such a storage change, but no private network and no server of this installation`}. The databases and the applications of the copy never get that way out.`;

/** Why the original is not stopped for it, though somebody said that it may be. */
function whyNotStopped(
  stop: ForeseenStop | null,
  asked: number,
): string | null {
  if (!stop) return 'Flui cannot tell how long it would be stopped for.';
  if (!stop.possible)
    return `The original is not stopped for it. ${stop.reason}`;
  return stop.minutes > asked
    ? `It would be stopped for about ${stop.minutes} minutes now, and it was said that it may be for ${asked}. Look again at what would be copied, then say it once more.`
    : null;
}

/** An administrator closed that port for applications: who agrees to the copy is told that this one job has it. */
const despiteRule = (
  { port }: ArchiveWay,
  rule: EgressPolicy | null | undefined,
): string | null =>
  rule && !rule.ports.some((p) => p.port === port && p.protocol === 'TCP')
    ? `This cluster does not let its applications out on port ${port}. This job uses it all the same, for as long as the load takes, and the rule of the cluster stays as it is.`
    : null;

export const isAllowed = (asked: Promise<void>): Promise<boolean> =>
  asked.then(
    () => true,
    (error) => {
      if (error instanceof ForbiddenException) return false;
      throw error;
    },
  );

const isFor = (asked: CarriedKey) => (k: CarriedKey) =>
  k.component === asked.component && k.variable === asked.variable;

function assertPerson(user: AuthenticatedUser): void {
  if (!ownerUserIdFor(user.userId)) {
    throw new ForbiddenException(
      'The data of the original is only given to a person, and this key is of a service.',
    );
  }
  if (user.temporaryInstancesOnly) {
    throw new ForbiddenException(
      'This key is limited to temporary instances, so it cannot read the data of the original.',
    );
  }
}

/** The applications whose data or keys a copy of real data reads. */
const readIn = (
  snapshot: StackSnapshot,
  asked: DataChoice[] | undefined,
): Set<string> => {
  const taken = takenIn(snapshot, asked);
  return new Set(
    [...taken, ...keysOfTaken(snapshot, taken)].map((c) => c.applicationId),
  );
};

async function asRefusal<T>(
  { label }: SnapshotComponent,
  refuse: (component: string, reason: string) => void,
  look: () => Promise<T>,
): Promise<T | null> {
  try {
    return await look();
  } catch (error) {
    if (!(error instanceof CannotGoOnError)) throw error;
    refuse(label, error.message.replace(`"${label}": `, ''));
    return null;
  }
}

const madeOf = (
  { name, label }: SnapshotComponent,
  applications: ApplicationEntity[] = [],
): ApplicationEntity | undefined =>
  applications.find((a) => [name, label].includes(a.componentName));

const imageOf = (
  component: SnapshotComponent,
  { made }: RealDataTarget,
): string | null =>
  madeOf(component, made?.applications)?.imageRef ?? component.image.ref;

const volumesOf = (
  component: SnapshotComponent,
  { made }: RealDataTarget,
): Array<{ size?: string }> =>
  madeOf(component, made?.applications)?.volumes ??
  (component.configuration as { volumes?: Array<{ size?: string }> }).volumes;

/** Another part of the same install makes this database, and Flui knows with which login. */
const signsInItself = (
  { install }: SnapshotComponent,
  snapshot: StackSnapshot,
  database: string,
): boolean =>
  !!install &&
  snapshot.components.some(
    (c) =>
      c.install === install &&
      factsOf(c, snapshot)?.ownDatabase?.name === database,
  );

/** The steps of a component that run on data that is copied. */
const restoredBy = (
  snapshot: StackSnapshot,
  component: SnapshotComponent,
  plan: StepPlan | undefined,
  taken: SnapshotComponent[],
): InitStep[] =>
  (plan?.steps ?? []).filter(
    (s) =>
      s.on.includes('restored') &&
      occasionIn(s, component, snapshot, (c) => taken.includes(c)) ===
        'restored',
  );

/**
 * With some of the data copied and some empty, a step is run for the one or
 * the other. Which are not run at all because of that, and why.
 */
function skippedIn(
  snapshot: StackSnapshot,
  plans: ReadonlyMap<string, StepPlan>,
  taken: SnapshotComponent[],
): string[] {
  const named = (all: SnapshotComponent[]) =>
    all.map((c) => `"${c.label}"`).join(', ');
  const isTaken = (c: SnapshotComponent) => taken.includes(c);
  return snapshot.components.flatMap((component) =>
    (plans.get(component.applicationId)?.steps ?? []).flatMap((step) => {
      const { name, on } = step;
      const occasion = occasionIn(step, component, snapshot, isTaken);
      if (on.includes(occasion)) return [];
      const data = workedOnBy(step, component, snapshot);
      const empty = data.filter((c) => c !== component && !isTaken(c));
      const what = `The step "${name}" of "${component.label}" will not run:`;
      if (occasion === 'empty' && on.includes('restored')) {
        return [
          `${what} it is only for copied data, and ${named(data)} starts empty.`,
        ];
      }
      if (occasion === 'restored' && on.includes('empty') && empty.length) {
        return [
          `${what} it is only for new data, and its component also reads ${named(data.filter(isTaken))}, which is copied. ${named(empty)} starts without what the step would put there. Name the database it works on in the \`service\` of its \`verify\`, or add \`restored\` to its \`on\`.`,
        ];
      }
      return [];
    }),
  );
}

/** Why the data cannot be written again with a new key; null when it can. */
function whyNotAgain(
  { applicationId, variable }: DataKey,
  sources: ApplicationEntity[],
  steps: InitStep[],
): string | null {
  if (!steps.some((s) => s.run)) {
    return 'Its flui.yaml has no command that would run on the copied data, on `restored`, so nothing would write its data again with the new key.';
  }
  if (!VARIABLE.test(variable)) {
    return 'Its name cannot be given to a command.';
  }
  const v = sources
    .find((a) => a.id === applicationId)
    ?.env?.find((e) => e.name === variable);
  return v?.value && !v.pending && !v.externalSecretRef
    ? null
    : 'Flui does not keep its value in the original, so a command cannot be given it.';
}

/** What is copied has to say so when it is not all of one moment. */
function momentsIn(
  { databases, keys }: Pick<ForeseenRealData, 'databases' | 'keys'>,
  { components }: StackSnapshot,
): string[] {
  const past = databases.filter((d) => d.backup);
  if (!past.length) return [];
  const named = (all: string[]) => all.map((n) => `"${n}"`).join(', ');
  const notes = [
    `The tables of ${named(past.map((d) => d.name))} are as they were then, and the code that runs on them is not. Where it needs newer ones, a step that runs on \`restored\` has to change them.`,
  ];
  const brokers = components.filter((c) => readsOriginal(brokerOf(c)));
  if (brokers.length) {
    notes.push(
      `What is set up in ${named(brokers.map((c) => c.label))} is as it is now.`,
    );
  }
  if (new Set(databases.map((d) => d.backup?.dataAt)).size > 1) {
    const each = databases.map(
      ({ name, backup }) =>
        `"${name}" is as it ${backup ? `was on ${momentLabel(backup.dataAt)}` : 'is now'}`,
    );
    notes.push(
      `What is copied is not all of one moment: ${each.join(', ')}. What one says of the other may not match.`,
    );
  }
  if (keys.some((k) => k.use !== 'new')) {
    notes.push(
      'The keys of the original are those it has today. If one was changed after the backup, what was written with the one before cannot be read.',
    );
  }
  return notes;
}

function notesFor(
  { snapshot, versions, permanent }: RealDataTarget,
  { keys, startsEmpty, databases, notAnonymized, stop }: ForeseenRealData,
  dumped: boolean,
  addsServers: boolean,
): string[] {
  const outside = outsideServicesIn(snapshot);
  const notes = [
    stop?.possible
      ? 'Nothing is written in the original. Its applications go on, unless you choose on purpose that they stop for it.'
      : 'Nothing is written in the original, and its applications go on.',
    ...(dumped
      ? [
          'A PostgreSQL or MariaDB database is read in one go, as it is at one moment. An application that has to change its tables meanwhile goes first, and the copy ends.',
        ]
      : []),
    'Until the data is copied, prepared and checked, nothing of the copy runs but what holds data, its brokers and the steps that prepare the data, and it has no address. Nobody can release, start or open anything in it. If any of it fails, what was copied is removed.',
    `Copying needs room on one of the servers. When none has it, the copy waits for up to ${ROOM_MINUTES} minutes and is then given up.${addsServers ? ' This cluster adds servers by itself, so one may be added meanwhile, and it is paid for.' : ''}`,
    ...(permanent
      ? [
          'After that nothing keeps the copy apart. Once it runs, it can send email, take payments and call any other outside service with the real data in it. Look at its settings for such services before you make it.',
          ...(outside
            ? [
                `By their names, these settings are for such services: ${outside}.`,
              ]
            : []),
        ]
      : [
          'From then on, for as long as it exists, the copy reaches neither the internet nor what the stack shares.',
        ]),
  ];
  if (versions.some((v) => v.from === 'pull_request')) {
    notes.push(
      'It runs a pull request. A commit pushed there later does not run on this data by itself: a person asks for it.',
    );
  }
  const shared = [...new Set(snapshot.components.flatMap(sharedBy))];
  if (shared.length) {
    const names = shared.map((s) => `"${s}"`).join(', ');
    notes.push(
      permanent
        ? `The steps that prepare the data find ${names} not answering. Once the copy runs it uses ${names} together with the original.`
        : `Its code finds ${names} not answering.`,
    );
  }
  if (snapshot.installs.length && databases.length) {
    notes.push(
      'People sign in to what came from the catalog with the accounts and passwords of the original.',
    );
  }
  if (startsEmpty.length) {
    notes.push(
      `The data of ${startsEmpty.map((s) => `"${s}"`).join(', ')} is not copied, and starts empty.`,
    );
  }
  const inMemory = inMemoryOnly(snapshot);
  if (inMemory.length) {
    notes.push(
      `${inMemory.map((c) => `"${c.label}"`).join(', ')} keeps its data in memory only, so in the copy it starts empty.`,
    );
  }
  const brokers = snapshot.components.filter((c) => readsOriginal(brokerOf(c)));
  if (brokers.length) {
    const without = brokers.filter(
      (c) => !databases.some((d) => d.name === c.label),
    );
    notes.push(
      `What is set up in ${brokers.map((c) => `"${c.label}"`).join(', ')} comes along when you may copy data of it too${without.length ? `, without messages or reading positions${without.length < brokers.length ? ` in ${without.map((c) => `"${c.label}"`).join(', ')}` : ''}` : ''}.`,
    );
  }
  for (const c of brokers) {
    const why = whyNeverCopied(c);
    if (why && brokerOf(c) !== 'debezium') {
      notes.push(`The messages of "${c.label}" cannot be copied: ${why}`);
    }
  }
  if (databases.some((d) => d.anonymizedBy.length)) {
    notes.push(
      'Flui knows that a step is declared as anonymizing and that its check passes, and nothing more of what is left in the data.',
    );
  }
  if (notAnonymized.length) {
    notes.push(
      `The data of ${notAnonymized.map((s) => `"${s}"`).join(', ')} stays as it is in the original, names and addresses of people included.`,
    );
  }
  for (const { component, variable, use } of keys) {
    if (use === 'new') {
      notes.push(
        `${variable} of "${component}" is new in the copy: what the original wrote with its own can no longer be read there. Delete it in a step that runs on \`restored\`, write it again with \`reencrypt\`, or take the original along.`,
      );
    }
    if (use === 'original') {
      notes.push(
        `The copy is given the ${variable} of "${component}" of the original: whoever reads the copy can read what it protects. It keeps it until it is removed, even when the data is taken away.`,
      );
    }
  }
  const others = otherNewSecretsOf(snapshot);
  if (others.length) {
    notes.push(
      `These are new in the copy too: ${others.map((o) => `${o.variable} of "${o.component}"`).join(', ')}. Flui does not take them for keys of the data. If the application encrypts with one of them, what the original wrote with it cannot be read there.`,
    );
  }
  return notes;
}
