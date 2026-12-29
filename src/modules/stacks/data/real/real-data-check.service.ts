import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { ClusterEntity } from '../../../infrastructure/clusters/entities/cluster.entity';
import { IAM_PERMISSION } from '../../../iam/constants/iam-permissions';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { factsOf } from '../../core/data-keys.core';
import type {
  CopyRefusal,
  SnapshotComponent,
} from '../../core/stack-snapshot.core';
import { CannotGoOnError } from '../../executor/executor-errors';
import { InstanceSpaceService } from '../../services/instance-space.service';
import { stackCopyRefused } from '../../stack-errors';
import { noteOf } from '../../core/copy-notes.core';
import {
  StepPlan,
  holdsData,
  occasionIn,
  whyNoCommand,
} from '../instance-data.core';
import { StepPlansService } from '../step-plans.service';
import {
  type RealDataAsk,
  type RealDataTarget,
  wantedIn,
  volumesOf,
} from './real-data-target.core';
import { RealDataAccessService } from './real-data-access.service';
import { type LookedAt, RealDataLookService } from './real-data-look.service';
import { keptWithout, keysOf } from './real-data-keys.core';
import {
  aboutDatabase,
  aboutLinks,
  momentsIn,
  notesFor,
  replacedIn,
  skippedIn,
} from './real-data-notes.core';
import {
  ONLY_BACKUPS_TRAVEL,
  keysOfTaken,
  settledIn,
  takenIn,
  whyNotSaid,
  whyNotWhole,
} from './data-choice.core';
import {
  anonymizedIn,
  copiedOnlyStopped,
  copiesVolumes,
  engineCopyOf,
  engineNameOf,
  uncovered,
} from './engines/engines.core';
import { ForeseenStop, type StopCheck, stopFor } from './original-stop.core';
import { OriginalStopCheckService } from './original-stop-check.service';
import { isStoppedForIt } from './original-stop.service';
import { emptyNotes, offerOf } from './offers.core';
import {
  AskedRealData,
  ForeseenRealData,
  roomNeeded,
  volumeBytesOf,
} from './real-data.core';

export { isAllowed } from './real-data-access.service';
export type { RealDataAsk, RealDataTarget } from './real-data-target.core';

const NOT_ISOLATED =
  'The servers of this cluster are not confirmed to keep applications on the same server apart over IPv6, so real data is not copied into a temporary instance there. Turn on server isolation for the cluster, wait until every server reports it, then try again.';

const MAY_BE_REACHED = noteOf(
  'databases_reachable',
  'The servers of this cluster are not confirmed to keep applications on the same server apart over IPv6. While the data is copied and prepared, another application on the same server may reach the databases of the copy that way, if it knows their address and password. Turn on server isolation for the cluster first to rule it out.',
);

const LEADS_BACK =
  'Its files say where the database of the original is, with the password, and a command run there by hand would use it. A permanent copy is not kept apart from the original, so its files are not copied there. Start them empty, or copy them into a temporary instance.';

const needsStop = (name: string) =>
  noteOf(
    'original_stopped',
    `The files of "${name}" are copied only with the original stopped. When you do not say that it may be, the copy is refused.`,
  );
const mayBeRefused = (name: string) =>
  noteOf(
    'files_may_lead_back',
    `"${name}": a permanent copy is refused if an address or a password of the original is in its files, or if they cannot all be searched for one. That shows only while they are read.`,
  );
const whyLeftBehind = (why: string) =>
  `Its files are copied only with the original stopped, and it cannot be. ${why} Let them start empty.`;

/** What `stopFor` is asked with, but for what is in the way. */
type StopFacts = [string[], LookedAt[], string[]];

/**
 * Whether the data of the original can go into an instance, and what would
 * become of it. Every refusal that can be known is found here, before
 * anything is made, stopped or read.
 */
@Injectable()
export class RealDataCheckService {
  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly access: ApplicationAccessService,
    private readonly plans: StepPlansService,
    private readonly space: InstanceSpaceService,
    private readonly encryption: EncryptionService,
    private readonly stops: OriginalStopCheckService,
    private readonly may: RealDataAccessService,
    private readonly looks: RealDataLookService,
  ) {}

  /** What is recorded of the request, or why it is refused. */
  async admit(
    user: AuthenticatedUser,
    target: RealDataTarget,
    ask: RealDataAsk,
  ): Promise<AskedRealData> {
    const { name } = target.snapshot.source;
    const wanted = wantedIn(target, ask);
    const sources = await this.may.assertMay(user, target, wanted);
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
    refused.push(
      ...notAgreedTo(target, ask, { notAnonymized, uncheckedBackups }),
    );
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
          onlyStopped,
          stopRefused,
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
    const sources = await this.may.assertMay(user, target, wanted);
    const choices = settledIn(snapshot, wanted);
    const offered = await this.may.offeredTo(user, target, sources);
    const databases = takenIn(snapshot, wanted);
    const foreseen: ForeseenRealData = {
      choices: choices.map(({ component, because: _, holds, ...choice }) => ({
        ...choice,
        component: component.label,
        engine: engineNameOf(component),
        confirm: holds ?? null,
        onlyStopped: copiedOnlyStopped(component),
        stopRefused: null,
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
      noted: [],
    };
    const { refused } = foreseen;
    const refuse = (component: string, reason: string, field?: string) =>
      refused.push({ component, field: field ?? null, reason });
    foreseen.noted.push(...emptyNotes(choices, isAway));
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const stopped = sources.filter(isStoppedForIt);
    let looked: Promise<StopCheck>;
    const check = () =>
      (looked ??= this.mayStop(user, target, kubeconfig, stopped));
    for (const choice of foreseen.choices.filter((c) => c.onlyStopped)) {
      choice.stopRefused = isAway
        ? ONLY_BACKUPS_TRAVEL
        : stopFor([], [{ bytes: 0, again: 0 }], [], await check()).reason;
    }
    if (!databases.length) {
      refuse(
        snapshot.source.name,
        'Everything of it would start empty, so nothing would be copied. Choose what to copy, or ask for a copy without the data of the original.',
      );
      return foreseen;
    }
    const isolated = await this.space.isIsolated(clusterId, kubeconfig);
    if (!isolated && !target.permanent) {
      refuse(cluster.name, NOT_ISOLATED);
      return foreseen;
    }
    if (!isolated) foreseen.noted.push(MAY_BE_REACHED);
    const original = isAway
      ? await this.may.kubeconfigThere(snapshot.source.clusterId)
      : kubeconfig;

    const plans = await this.plansOf(target, sources, databases, refuse);
    const checks = anonymizedIn(snapshot, plans, databases);
    for (const { label } of target.permanent
      ? databases.filter((c) => factsOf(c, snapshot)?.connection)
      : []) {
      refuse(label, LEADS_BACK);
    }
    foreseen.notAnonymized = uncovered(snapshot, plans, databases).map(
      (c) => c.label,
    );
    const copied: LookedAt[] = [];
    const asked = {
      user,
      target,
      ask,
      sources,
      cluster,
      kubeconfig,
      original,
      noted: foreseen.noted,
    };
    for (const component of databases) {
      const { label, applicationId } = component;
      const choice = foreseen.choices.find((c) => c.component === label);
      const roomBytes = volumeBytesOf(volumesOf(component, target));
      const facts = await asRefusal(component, refuse, () =>
        this.looks.look(component, choice, roomBytes, asked),
      );
      if (!facts) continue;
      if (facts.chosen) Object.assign(choice, facts.chosen);
      copied.push(facts);
      foreseen.databases.push(
        copiedDatabase(component, facts, roomBytes, checks.get(applicationId)),
      );
      if (facts.isUnchecked) foreseen.uncheckedBackups.push(label);
      foreseen.noted.push(...aboutDatabase(label, facts, !!target.made));
      if (
        target.permanent &&
        copiesVolumes(sources.find((a) => a.id === applicationId))
      ) {
        foreseen.noted.push(mayBeRefused(label));
      }
    }
    const stop: StopFacts = [
      snapshot.components
        .filter((c) => stopped.some((a) => a.id === c.applicationId))
        .map((c) => c.label),
      copied,
      choices.flatMap(({ component, use, from }) =>
        use === 'copy' && from === 'backup' ? [component.label] : [],
      ),
    ];
    const alone = stopFor(...stop);
    foreseen.stop = alone.possible ? stopFor(...stop, await check()) : alone;
    for (const { name } of foreseen.databases) {
      const choice = foreseen.choices.find((c) => c.component === name);
      if (!choice.onlyStopped) continue;
      if (foreseen.stop.possible) foreseen.noted.push(needsStop(name));
      else refuse(name, whyLeftBehind(foreseen.stop.reason));
    }
    const keys = keysOfTaken(snapshot, databases);
    foreseen.keys = keysOf(
      target,
      ask,
      keys,
      databases,
      sources,
      plans,
      refuse,
    );
    foreseen.noted.push(...keptWithout(target, keys));
    if (target.made?.hasData) {
      foreseen.noted.push(...replacedIn(foreseen, snapshot));
    }
    foreseen.noted.push(
      ...skippedIn(snapshot, plans, databases),
      ...aboutLinks(snapshot, databases, !!target.permanent),
    );
    const dumped = databases.some(
      (c) =>
        !engineCopyOf(sources.find((a) => a.id === c.applicationId)) &&
        !foreseen.choices.some(
          (d) => d.component === c.label && d.from === 'backup',
        ),
    );
    foreseen.noted.push(
      ...momentsIn(foreseen, snapshot),
      ...notesFor(target, foreseen, dumped, cluster.autoscalingEnabled),
    );
    return foreseen;
  }

  /** What keeps the original from being stopped, whatever is copied. */
  private async mayStop(
    user: AuthenticatedUser,
    { snapshot, made }: RealDataTarget,
    kubeconfig: string,
    stopped: ApplicationEntity[],
  ): Promise<StopCheck> {
    const own = made?.applications[0];
    return (
      (await this.may.whoMayNotStop(user, stopped)) ??
      (await this.stops.foresee(
        kubeconfig,
        snapshot.source.stackId,
        stopped,
        own?.stackInstanceId ?? own?.stackId ?? null,
      ))
    );
  }

  assertMayPutBack(
    ...asked: Parameters<RealDataAccessService['assertMayPutBack']>
  ): Promise<void> {
    return this.may.assertMayPutBack(...asked);
  }

  private async plansOf(
    { snapshot, versions, dependencyChoices }: RealDataTarget,
    sources: ApplicationEntity[],
    taken: SnapshotComponent[],
    refuse: (component: string, reason: string) => void,
  ): Promise<Map<string, StepPlan>> {
    const plans = new Map<string, StepPlan>();
    for (const component of snapshot.components) {
      const version = versions.find(
        (v) => v.applicationId === component.applicationId,
      );
      if (!version?.image) continue;
      const app = sources.find((a) => a.id === component.applicationId);
      const plan = await asRefusal(component, refuse, () =>
        this.plans.planOf(app, component, version, snapshot, dependencyChoices),
      );
      if (!plan) continue;
      plans.set(component.applicationId, plan);
      const isTaken = (c: SnapshotComponent) => taken.includes(c);
      const runs = plan.steps.filter((s) =>
        s.on.includes(occasionIn(s, component, snapshot, isTaken)),
      );
      const why = whyNoCommand(app, runs);
      if (why) refuse(component.label, why);
    }
    return plans;
  }
}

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

/** What the plan warns about and nobody said yes to. */
function notAgreedTo(
  { made }: RealDataTarget,
  ask: RealDataAsk,
  {
    notAnonymized,
    uncheckedBackups,
  }: Pick<ForeseenRealData, 'notAnonymized' | 'uncheckedBackups'>,
): CopyRefusal[] {
  const refused: CopyRefusal[] = [];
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
    const first = made ? ', and what is in this copy now is removed first' : '';
    refused.push(
      ...uncheckedBackups.map((component) => ({
        component,
        field: null,
        reason: `Whether this backup fits cannot be told before it is loaded${first}. Choose another one, or confirm on purpose, with \`uncheckedBackups\`, that it is tried all the same.`,
      })),
    );
  }
  return refused;
}

const copiedDatabase = (
  component: SnapshotComponent,
  facts: LookedAt,
  roomBytes: number,
  checks: Array<{ step: string; component: string }> = [],
): ForeseenRealData['databases'][number] => {
  const { chosen } = facts;
  return {
    name: component.label,
    engine: engineNameOf(component),
    database: facts.database,
    version: facts.major,
    tables: facts.tables,
    bytes: facts.bytes,
    neededBytes: facts.takes ?? roomNeeded(facts.bytes),
    roomBytes,
    anonymizedBy: checks.map((c) => `${c.step} of "${c.component}"`),
    backup: chosen
      ? {
          artifactId: chosen.artifactId,
          takenAt: chosen.takenAt,
          dataAt: chosen.at ?? chosen.takenAt,
        }
      : null,
  };
};
