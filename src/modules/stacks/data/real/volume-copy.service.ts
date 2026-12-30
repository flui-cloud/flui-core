import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import { claimNameForVolume } from '../../../applications/services/application-manifest-generator.service';
import { factsOf } from '../../core/data-keys.core';
import type { SnapshotComponent } from '../../core/stack-snapshot.core';
import { rowOf } from '../../executor/copy-components.service';
import { CannotGoOnError } from '../../executor/executor-errors';
import type { DataWork } from '../data-work';
import type { DataRun } from '../instance-data.core';
import { StepJob, jobName } from '../step-job.core';
import { OriginalSecretsService } from './original-secrets.service';
import { GOES_AFTER_SECONDS } from './copy-job.core';
import { OriginalLookService } from './original-look.service';
import { needlesIn, notSearched } from './secret-search.core';
import { EngineCopy } from './engines/engine-copy';
import { Receiving, receiverOf, volumeJobs } from './engines/volume-jobs.core';

/** What Flui puts after the name of an application to reach it, its pooler or its standbys. */
const HOSTS = ['svc', 'headless', 'pooler', 'ha'];

/** What the copy of an application's volumes needs besides the application. */
export interface VolumesOf {
  /** Every application of the original. */
  parts: ApplicationEntity[];
  receiving: () => Promise<Receiving>;
}

const labelIn = ({ work }: DataWork, { id, name }: ApplicationEntity): string =>
  work.snapshot.components.find((c) => c.applicationId === id)?.label ?? name;

/** Copies the volumes of an original as they lie there, by a job on each side. */
@Injectable()
export class VolumeCopyService {
  constructor(
    private readonly k8s: KubernetesService,
    private readonly secrets: OriginalSecretsService,
    private readonly originals: OriginalLookService,
  ) {}

  async volumeJob(
    w: DataWork,
    run: DataRun,
    component: SnapshotComponent,
    source: ApplicationEntity,
    engine: EngineCopy,
    { parts, receiving }: VolumesOf,
  ): Promise<StepJob> {
    const { label } = component;
    const { kubeconfig, namespace } = w;
    if (w.held.kind === 'clone') {
      const { hidden } = await this.secrets.searchedFor(
        kubeconfig,
        source,
        parts,
        (p) => labelIn(w, p),
      );
      if (hidden.length) throw new CannotGoOnError(notSearched(hidden), label);
    }
    const target = await this.originals.running(
      kubeconfig,
      source,
      engine,
      label,
    );
    if (!target.node) {
      throw new CannotGoOnError(
        'Flui cannot tell which server the original runs on, and its volume can only be read there. Ask again once it runs.',
        label,
      );
    }
    const { stopOriginal } = w.instance.realData;
    if (engine.onlyStopped && !stopOriginal) {
      throw new CannotGoOnError(
        'Its files are copied only with the original stopped, and nobody said that it may be. Ask for the data again.',
        label,
      );
    }
    const claims = await this.claimsOf(w, component, source);
    const facts = await this.originals.lookInto(
      kubeconfig,
      source,
      engine,
      label,
      w.work.snapshot,
    );
    const { snapshot } = w.work;
    const { connection } = factsOf(component, snapshot) ?? {};
    const to = await receiving();
    // The one that waits may be there already, and it only knows the word it was given.
    const waiting = await this.k8s.getResource(
      kubeconfig,
      'Secret',
      jobName({ kind: run.kind, id: receiverOf(run) }),
      namespace,
    );
    const known = waiting?.data?.token;
    return volumeJobs({
      run,
      token: known
        ? Buffer.from(known, 'base64').toString()
        : randomBytes(24).toString('hex'),
      from: { target, claims },
      to: {
        ...to,
        namespace,
        ...(w.held.kind === 'clone' ? { clone: w.held.id } : {}),
      },
      facts,
      needles: {
        addresses: parts.flatMap(({ slug }) =>
          HOSTS.map((end) => `${slug}-${end}`),
        ),
        passwords: (
          await this.secrets.passwordsOf(kubeconfig, source, parts)
        ).flatMap((p) => (p.isLeft ? [] : needlesIn(p.value ?? ''))),
        settled:
          connection && w.held.kind === 'instance' ? [connection.file] : [],
      },
      goesAfterSeconds: GOES_AFTER_SECONDS,
      twice: !!stopOriginal,
    });
  }

  /** The volumes of the original for each of the copy, or why one cannot be read. */
  private async claimsOf(
    w: DataWork,
    component: SnapshotComponent,
    source: ApplicationEntity,
  ): Promise<string[]> {
    const claims: string[] = [];
    for (const { name } of rowOf(component, w.work).volumes ?? []) {
      const volume = source.volumes?.find((v) => v.name === name);
      const claim = volume && claimNameForVolume(source, volume);
      const there =
        claim &&
        (await this.k8s.getResource(
          w.kubeconfig,
          'PersistentVolumeClaim',
          claim,
          source.k8sNamespace,
        ));
      const modes: string[] = there?.spec?.accessModes ?? [];
      if (!there || modes.includes('ReadWriteOncePod')) {
        throw new CannotGoOnError(
          there
            ? `Its volume "${name}" can be used by one program at a time, so it cannot be read while the original runs.`
            : `The original has no volume "${name}" any more, so its data cannot be copied.`,
          component.label,
        );
      }
      claims.push(claim);
    }
    return claims;
  }
}
