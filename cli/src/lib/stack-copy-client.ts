import type {
  CreateStackInstanceDto,
  UpdateStackInstanceDto,
} from '../../../src/modules/stacks/dto/stack-instance-request.dto';
import type {
  CreatedStackInstanceDto,
  StackInstanceDetailDto,
  StackInstanceDto,
  StackInstancePlanDto,
  StackInstanceRemovalPreviewDto,
} from '../../../src/modules/stacks/dto/stack-instance-response.dto';
import type {
  RealDataPlanDto,
  RecreateWithDataDto,
  StackInstanceWithDataPlanDto,
} from '../../../src/modules/stacks/dto/stack-real-data.dto';
import type {
  CloneStackDto,
  StackCloneDto,
  StackClonePlanDto,
  StackCloneWithDataPlanDto,
} from '../../../src/modules/stacks/dto/stack-clone.dto';
import type {
  InstanceSettingsDto,
  ProjectInstanceLimitsDto,
  SetInstanceLimitsDto,
} from '../../../src/modules/stacks/dto/instance-limits.dto';
import type { ApiClient } from './api-client';
import { StackClient, known } from './stack-client';

/** A type of the API as it travels: dates are text. */
type Wire<T> = T extends Date
  ? string
  : T extends (infer U)[]
    ? Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T;

export type Instance = Wire<StackInstanceDto>;
export type InstanceDetail = Wire<StackInstanceDetailDto>;
export type InstancePlan = Wire<StackInstancePlanDto>;
export type InstanceRemoval = Wire<StackInstanceRemovalPreviewDto>;
export type InstanceWithDataPlan = Wire<StackInstanceWithDataPlanDto>;
export type RealDataPlan = Wire<RealDataPlanDto>;
export type RealDataConfirmed = Wire<RecreateWithDataDto>;
export type DataKeyChoice = RealDataConfirmed['dataKeys'][number];
export type DataChoice = RealDataConfirmed['databases'][number];
export type InstanceRequest = Wire<CreateStackInstanceDto>;
export type InstanceChange = Wire<UpdateStackInstanceDto>;
export type Clone = Wire<StackCloneDto>;
export type ClonePlan = Wire<StackClonePlanDto>;
export type CloneWithDataPlan = Wire<StackCloneWithDataPlanDto>;
export type CloneRequest = Wire<CloneStackDto>;
export type CopyVersion = InstanceRequest['versions'][number];
export type CopyAnswer = InstanceRequest['answers'][number];
export type InstanceSettings = InstanceSettingsDto;
export type InstanceLimitsInput = SetInstanceLimitsDto;
export type ProjectLimits = ProjectInstanceLimitsDto;

const seg = encodeURIComponent;

/** A plan reads every component and, on another cluster, every image. */
const PLAN_TIMEOUT_MS = 120_000;

/** What gets past the sign-in of one address, or why there is nothing for it. */
export interface AddressKey {
  component: string;
  url: string;
  cookie: string | null;
  until: string | null;
  reason: string | null;
}

/** Temporary instances and permanent copies of a stack. */
export class StackCopyClient {
  constructor(private readonly api: ApiClient) {}

  static of(stacks: StackClient): StackCopyClient {
    return new StackCopyClient(stacks.api);
  }

  list(
    projectId: string,
    stackId: string,
    { removed = false } = {},
  ): Promise<Instance[]> {
    return this.ask(
      this.api.get(
        `${stackAt(projectId, stackId)}/instances${removed ? '?includeRemoved=true' : ''}`,
      ),
    );
  }

  plan(
    projectId: string,
    stackId: string,
    input: InstanceRequest,
  ): Promise<InstancePlan> {
    return this.ask(
      this.api.post(`${stackAt(projectId, stackId)}/instances/plan`, input, {
        timeoutMs: PLAN_TIMEOUT_MS,
      }),
    );
  }

  create(
    projectId: string,
    stackId: string,
    input: InstanceRequest,
  ): Promise<Wire<CreatedStackInstanceDto>> {
    return this.ask(
      this.api.post(
        `${stackAt(projectId, stackId)}/instances`,
        { ...input, via: 'cli' },
        { timeoutMs: PLAN_TIMEOUT_MS },
      ),
    );
  }

  planWithData(
    projectId: string,
    stackId: string,
    input: InstanceRequest & Pick<RealDataConfirmed, 'dataKeys' | 'databases'>,
  ): Promise<InstanceWithDataPlan> {
    return this.ask(
      this.api.post(
        `${stackAt(projectId, stackId)}/instances/from-production/plan`,
        input,
        { timeoutMs: PLAN_TIMEOUT_MS },
      ),
    );
  }

  createWithData(
    projectId: string,
    stackId: string,
    input: InstanceRequest & RealDataConfirmed,
  ): Promise<Wire<CreatedStackInstanceDto>> {
    return this.ask(
      this.api.post(
        `${stackAt(projectId, stackId)}/instances/from-production`,
        { ...input, via: 'cli' },
        { timeoutMs: PLAN_TIMEOUT_MS },
      ),
    );
  }

  planDataAgain(
    projectId: string,
    id: string,
    input: Pick<RealDataConfirmed, 'dataKeys' | 'databases'>,
  ): Promise<RealDataPlan> {
    return this.ask(
      this.api.post(
        `${instanceAt(projectId, id)}/recreate-from-production/plan`,
        input,
        { timeoutMs: PLAN_TIMEOUT_MS },
      ),
    );
  }

  recreateWithData(
    projectId: string,
    id: string,
    input: RealDataConfirmed,
  ): Promise<InstanceDetail> {
    return this.ask(
      this.api.post(
        `${instanceAt(projectId, id)}/recreate-from-production`,
        input,
        { timeoutMs: PLAN_TIMEOUT_MS },
      ),
    );
  }

  get(projectId: string, id: string): Promise<InstanceDetail> {
    return this.ask(this.api.get(instanceAt(projectId, id)));
  }

  change(
    projectId: string,
    id: string,
    input: InstanceChange,
  ): Promise<InstanceDetail> {
    return this.ask(this.api.patch(instanceAt(projectId, id), input));
  }

  retry(
    projectId: string,
    id: string,
    dataChecked: boolean,
  ): Promise<InstanceDetail> {
    return this.ask(
      this.api.post(`${instanceAt(projectId, id)}/retry`, checked(dataChecked)),
    );
  }

  /** Both answer at once: what is asked goes on by itself. */
  rest(
    projectId: string,
    id: string,
    what: 'sleep' | 'wake',
  ): Promise<InstanceDetail> {
    return this.ask(this.api.post(`${instanceAt(projectId, id)}/${what}`));
  }

  addressKeys(projectId: string, id: string): Promise<{ keys: AddressKey[] }> {
    return this.ask(this.api.post(`${instanceAt(projectId, id)}/address-keys`));
  }

  /** `recreate` starts from nothing, `restore` from what an update saved. */
  renewData(
    projectId: string,
    id: string,
    from: 'recreate' | 'restore',
  ): Promise<InstanceDetail> {
    return this.ask(this.api.post(`${instanceAt(projectId, id)}/data/${from}`));
  }

  removalPreview(projectId: string, id: string): Promise<InstanceRemoval> {
    return this.ask(
      this.api.get(`${instanceAt(projectId, id)}/removal-preview`),
    );
  }

  /** Without `lastBackup`, one that waits for its last backup goes on waiting. */
  remove(
    projectId: string,
    id: string,
    lastBackup?: boolean,
  ): Promise<Instance> {
    const at = instanceAt(projectId, id);
    return this.ask(
      lastBackup === undefined
        ? this.api.delete(at)
        : this.api.delete(at, { data: { lastBackup } }),
    );
  }

  abandon(projectId: string, id: string): Promise<Instance> {
    return this.ask(this.api.post(`${instanceAt(projectId, id)}/abandon`));
  }

  clonePlan(
    projectId: string,
    stackId: string,
    input: CloneRequest,
  ): Promise<ClonePlan> {
    return this.ask(
      this.api.post(`${stackAt(projectId, stackId)}/clone/plan`, input, {
        timeoutMs: PLAN_TIMEOUT_MS,
      }),
    );
  }

  clone(
    projectId: string,
    stackId: string,
    input: CloneRequest,
  ): Promise<Clone> {
    return this.ask(
      this.api.post(`${stackAt(projectId, stackId)}/clone`, input, {
        timeoutMs: PLAN_TIMEOUT_MS,
      }),
    );
  }

  planCloneWithData(
    projectId: string,
    stackId: string,
    input: CloneRequest & Pick<RealDataConfirmed, 'dataKeys' | 'databases'>,
  ): Promise<CloneWithDataPlan> {
    return this.ask(
      this.api.post(
        `${stackAt(projectId, stackId)}/clone/from-production/plan`,
        input,
        { timeoutMs: PLAN_TIMEOUT_MS },
      ),
    );
  }

  cloneWithData(
    projectId: string,
    stackId: string,
    input: CloneRequest & RealDataConfirmed,
  ): Promise<Clone> {
    return this.ask(
      this.api.post(
        `${stackAt(projectId, stackId)}/clone/from-production`,
        input,
        { timeoutMs: PLAN_TIMEOUT_MS },
      ),
    );
  }

  cloning(projectId: string, stackId: string): Promise<Clone> {
    return this.ask(this.api.get(`${stackAt(projectId, stackId)}/cloning`));
  }

  retryClone(
    projectId: string,
    stackId: string,
    dataChecked: boolean,
  ): Promise<Clone> {
    return this.ask(
      this.api.post(
        `${stackAt(projectId, stackId)}/cloning/retry`,
        checked(dataChecked),
      ),
    );
  }

  planCloneDataAgain(
    projectId: string,
    stackId: string,
    input: Pick<RealDataConfirmed, 'dataKeys' | 'databases'>,
  ): Promise<RealDataPlan> {
    return this.ask(
      this.api.post(
        `${stackAt(projectId, stackId)}/cloning/retry-from-production/plan`,
        input,
        { timeoutMs: PLAN_TIMEOUT_MS },
      ),
    );
  }

  copyCloneDataAgain(
    projectId: string,
    stackId: string,
    input: RealDataConfirmed,
  ): Promise<Clone> {
    return this.ask(
      this.api.post(
        `${stackAt(projectId, stackId)}/cloning/retry-from-production`,
        input,
        { timeoutMs: PLAN_TIMEOUT_MS },
      ),
    );
  }

  abandonClone(projectId: string, stackId: string): Promise<Clone> {
    return this.ask(this.api.delete(`${stackAt(projectId, stackId)}/cloning`));
  }

  settings(): Promise<InstanceSettings> {
    return this.ask(this.api.get('/stack-instance-settings'));
  }

  setSettings(limits: InstanceLimitsInput): Promise<InstanceSettings> {
    return this.ask(this.api.put('/stack-instance-settings', limits));
  }

  /** Null follows the installation. */
  async projectLimits(projectId: string): Promise<ProjectLimits | null> {
    const project = await this.api.get<{
      instanceLimits?: ProjectLimits | null;
    }>(`/projects/${seg(projectId)}`);
    return project.instanceLimits ?? null;
  }

  async setProjectLimits(
    projectId: string,
    instanceLimits: ProjectLimits | null,
  ): Promise<ProjectLimits | null> {
    const project = await this.api.patch<{
      instanceLimits?: ProjectLimits | null;
    }>(`/projects/${seg(projectId)}`, { instanceLimits });
    return project.instanceLimits ?? null;
  }

  private ask<T>(call: Promise<T>): Promise<T> {
    return known(call, 'copies of stacks');
  }
}

const stackAt = (projectId: string, stackId: string) =>
  `/projects/${seg(projectId)}/stacks/${seg(stackId)}`;
const instanceAt = (projectId: string, id: string) =>
  `/projects/${seg(projectId)}/stack-instances/${seg(id)}`;
const checked = (dataChecked: boolean) => (dataChecked ? { dataChecked } : {});
