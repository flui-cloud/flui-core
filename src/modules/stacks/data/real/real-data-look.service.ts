import { Injectable } from '@nestjs/common';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { ownerUserIdFor } from '../../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { ClusterEntity } from '../../../infrastructure/clusters/entities/cluster.entity';
import type { EgressPolicy } from '../../../infrastructure/egress/egress-policy.core';
import { factsOf } from '../../core/data-keys.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../../core/stack-snapshot.core';
import { CannotGoOnError } from '../../executor/executor-errors';
import { type CopyNote, noteOf } from '../../core/copy-notes.core';
import type { ArchiveWay } from '../restored/archive-way.service';
import {
  type RealDataAsk,
  type RealDataTarget,
  madeOf,
  imageOf,
} from './real-data-target.core';
import type { EngineFacts } from './engines/engine-copy';
import { ONLY_BACKUPS_TRAVEL } from './data-choice.core';
import { copiesVolumes } from './engines/engines.core';
import { RealCopyService, notSearched } from './real-copy.service';
import {
  type BackupFacts,
  BackupDataService,
  type FilledBy,
} from './backup-data.service';
import type { CopyFacts } from './copy-scripts.core';
import { ForeseenRealData, whyNoRoom } from './real-data.core';

type Choice = ForeseenRealData['choices'][number];
export type LookedAt = CopyFacts &
  Partial<BackupFacts & Pick<EngineFacts, 'takes'>>;

/** For whom it is looked at, and where it would go. */
export interface LookAsked {
  user: AuthenticatedUser;
  target: RealDataTarget;
  ask: RealDataAsk;
  sources: ApplicationEntity[];
  /** The cluster of the copy, and the way in to it. */
  cluster: ClusterEntity;
  kubeconfig: string;
  /** To the one of the original: null when it cannot be asked. */
  original: string | null;
  noted: CopyNote[];
}

/** Looks at what would be copied of one component, where it is now or in its backup. */
@Injectable()
export class RealDataLookService {
  constructor(
    private readonly copies: RealCopyService,
    private readonly backups: BackupDataService,
  ) {}

  /** What is in it. It cannot be copied when this throws; `noted` is added to. */
  async look(
    component: SnapshotComponent,
    choice: Choice,
    roomBytes: number,
    asked: LookAsked,
  ): Promise<LookedAt> {
    const { target, sources, noted } = asked;
    const { snapshot, clusterId } = target;
    const isAway = clusterId !== snapshot.source.clusterId;
    if (isAway && choice.from !== 'backup') {
      throw new CannotGoOnError(ONLY_BACKUPS_TRAVEL);
    }
    const source = sources.find((a) => a.id === component.applicationId);
    const facts = await this.read(component, source, choice, roomBytes, asked);
    if (isAway) facts.noted.push(await this.wayOut(facts, asked));
    assertRoom(facts, roomBytes);
    if (copiesVolumes(source)) {
      noted.push(...(await this.search(component, source, asked)));
    }
    if (facts.own && !signsInItself(component, snapshot, facts.database)) {
      throw new CannotGoOnError(
        `Its data is in "${facts.database}", a database the application made by itself, and Flui does not know how the copy signs in to it.`,
      );
    }
    return facts;
  }

  private async read(
    component: SnapshotComponent,
    source: ApplicationEntity,
    choice: Choice,
    roomBytes: number,
    { user, target, ask, kubeconfig, original }: LookAsked,
  ): Promise<LookedAt> {
    const { snapshot, projectId, clusterId } = target;
    const { label } = component;
    const into: FilledBy = {
      image: imageOf(component, target),
      roomBytes,
      isMeasurable: this.copies.isMeasurable(
        madeOf(component, target.made?.applications) ?? source,
      ),
      isAway: clusterId !== snapshot.source.clusterId,
    };
    if (choice.from !== 'backup') {
      return this.copies.look(kubeconfig, source, label, snapshot);
    }
    if (choice.fresh) {
      return this.backups.lookAtNew(original, source, label, into, snapshot);
    }
    return this.backups.look(
      original,
      source,
      choice,
      label,
      into,
      {
        asked: { by: ownerUserIdFor(user.userId), keyId: ask.keyId },
        to: { projectId, clusterId },
      },
      snapshot,
    );
  }

  private async wayOut(
    { destinationId }: LookedAt,
    { kubeconfig, cluster }: LookAsked,
  ): Promise<CopyNote> {
    const way = await this.backups.wayTo(kubeconfig, { destinationId });
    const despite = despiteRule(way, cluster.egressPolicy);
    return noteOf(
      despite ? 'way_out_despite_rule' : 'way_out',
      [wayInWords(way), despite].filter(Boolean).join(' '),
    );
  }

  /** What of the original its files may still hold. */
  private async search(
    component: SnapshotComponent,
    source: ApplicationEntity,
    { target: { snapshot, permanent }, sources, kubeconfig }: LookAsked,
  ): Promise<CopyNote[]> {
    const found: CopyNote[] = [];
    const { hidden, words, left } = await this.copies.searchedFor(
      kubeconfig,
      source,
      sources,
      ({ id }) => snapshot.components.find((c) => c.applicationId === id).label,
    );
    if (hidden.length && permanent) {
      throw new CannotGoOnError(notSearched(hidden));
    }
    if (left.length) {
      found.push(
        noteOf(
          'passwords_may_remain',
          `"${component.label}": these are marked as secret, but Flui takes them for the name of a user or of a place and does not look for them in its files: ${left.join('; ')}.`,
        ),
      );
    }
    if (words.length && permanent) {
      found.push(
        noteOf(
          'secret_is_a_word',
          `"${component.label}": its files are not kept if a secret of the original is found in them, and what is an ordinary word may be there for another reason: ${words.join('; ')}. Take the mark of a secret off those that are none first, or give them another value.`,
        ),
      );
    }
    if (hidden.length) {
      found.push(
        noteOf(
          'passwords_may_remain',
          `"${component.label}": Flui cannot look in its files for all the passwords of the original, so it will not tell if these are there: ${hidden.join('; ')}.`,
        ),
      );
    }
    return found;
  }
}

function assertRoom(facts: LookedAt, roomBytes: number): void {
  const full = facts.takes ? null : whyNoRoom(facts.bytes, roomBytes);
  if (full) {
    throw new CannotGoOnError(
      facts.isMeasured === false
        ? `This backup does not say how much it holds. The original takes ${full} Choose a backup that says it, or give the database of the original a bigger volume first.`
        : `Its data takes ${full} Give the database of the original a bigger volume first.`,
    );
  }
}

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

/** Said before anybody says yes: it is more than the storage of the backup when that is on the internet. */
const wayInWords = ({ host, port, only }: ArchiveWay): string => {
  const reached = only
    ? 'that storage and nothing else outside'
    : `every address on the internet on port ${port}, because the ones of such a storage change, but no private network and no server of this installation`;
  return `it is read from ${host} by a job on the cluster of the copy, in a space of its own that is removed when it is over. Meanwhile that job can reach ${reached}. The databases and the applications of the copy never get that way out.`;
};

/** An administrator closed that port for applications: who agrees to the copy is told that this one job has it. */
const despiteRule = (
  { port }: ArchiveWay,
  rule: EgressPolicy | null | undefined,
): string | null =>
  rule && !rule.ports.some((p) => p.port === port && p.protocol === 'TCP')
    ? `This cluster does not let its applications out on port ${port}. This job uses it all the same, for as long as the load takes, and the rule of the cluster stays as it is.`
    : null;
