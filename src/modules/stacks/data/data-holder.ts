import { FindOptionsWhere, In } from 'typeorm';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  CLONE_DATA_LABEL,
  DATA_JOB_LABEL,
} from '../../infrastructure/egress/egress-policy.core';
import type { ProjectTarget } from '../../applications/services/application-access.service';
import type {
  StackInstanceEntity,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import type { CopyAnswers } from '../core/copy-remap.core';
import { dataKeysOf } from '../core/data-keys.core';
import { snapshotFrom } from '../core/stack-snapshot.core';
import type {
  CloningStack,
  HeldCloning,
  StackCloningRepository,
} from '../repositories/stack-cloning.repository';
import type {
  HeldInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import type { DataWanted, InstanceData } from './instance-data.core';

/** Where the data goes, and what was asked of it. */
export type DataPlace = Pick<
  StackInstanceEntity,
  'namespace' | 'clusterId' | 'projectId' | 'code' | 'realData' | 'dataWanted'
> &
  Partial<Pick<StackInstanceEntity, 'dependencyChoices' | 'ceiling'>> & {
    /** A permanent copy, in the space of a project. */
    permanent?: true;
  };

/** What a person has to be allowed to do where the data goes. */
export const targetOf = ({
  projectId,
  clusterId,
  permanent,
}: Pick<
  DataPlace,
  'projectId' | 'clusterId' | 'permanent'
>): ProjectTarget => ({
  projectId,
  clusterId,
  ...(permanent ? {} : { instance: {} }),
});

/** Whose data it is: a temporary instance, or a permanent copy while it is made. */
export interface DataHolder extends HeldInstance {
  kind: 'instance' | 'clone';
  /** Its applications, and no other's: all that may be stopped, or have its volumes thrown away. */
  members: FindOptionsWhere<ApplicationEntity>;
  owns: (app: ApplicationEntity) => boolean;
  dataOf: () => Promise<InstanceData | null>;
  /** What was asked about it last. */
  wantedOf: () => Promise<DataWanted | null>;
  /** False when somebody else holds it, or something else is wanted now. `versions`: those it goes back to. */
  writeData: (
    data: InstanceData,
    versions?: StackInstanceVersion[],
  ) => Promise<boolean>;
  /** The keys of the original in its settings, by name. */
  keysKept: () => Promise<string[]>;
  /** What it is called in what people read. */
  called: string;
}

/** The jobs on its data: in a space of its own all there are, and otherwise those that carry its id. */
export const jobsOf = ({ kind, id }: Pick<DataHolder, 'kind' | 'id'>) =>
  kind === 'clone' ? `${CLONE_DATA_LABEL}=${id}` : DATA_JOB_LABEL;

export const holderOfInstance = (
  instances: StackInstancesRepository,
  held: HeldInstance,
  decrypt: (sealed: string) => string,
): DataHolder => ({
  ...held,
  kind: 'instance',
  called: 'this temporary instance',
  members: { stackInstanceId: held.id },
  owns: (app) => app.stackInstanceId === held.id,
  dataOf: () => instances.dataOf(held.id),
  wantedOf: async () => (await instances.findById(held.id))?.dataWanted ?? null,
  writeData: (data, versions) => instances.writeData(held, data, versions),
  keysKept: async () => {
    const sealed = await instances.sealedOf(held.id);
    if (!sealed.answersSealed || !sealed.snapshotSealed) return [];
    const answers: CopyAnswers = JSON.parse(decrypt(sealed.answersSealed));
    return dataKeysOf(snapshotFrom(decrypt(sealed.snapshotSealed)))
      .filter((k) => answers[k.component]?.[k.variable]?.use === 'source')
      .map((k) => `${k.variable} of "${k.component}"`);
  },
});

/** Its space is one others use too, so what is its own is only what it recorded. */
export const holderOfClone = (
  clones: StackCloningRepository,
  held: HeldCloning,
  { cloning }: CloningStack,
): DataHolder => ({
  id: held.id,
  token: held.token,
  generation: held.attempt,
  kind: 'clone',
  called: 'this copy',
  members: { stackId: held.id, id: In(cloning.applicationIds) },
  owns: (app) =>
    app.stackId === held.id && cloning.applicationIds.includes(app.id),
  dataOf: async () => (await clones.find(held.id))?.cloning.data ?? null,
  wantedOf: async () => cloning.dataWanted ?? null,
  writeData: (data) => clones.writeData(held, data),
  keysKept: async () =>
    (cloning.keysTaken ?? []).map((k) => `${k.variable} of "${k.component}"`),
});
