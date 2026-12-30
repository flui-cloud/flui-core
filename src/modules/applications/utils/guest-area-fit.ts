import { parseStorageQuantityToBytes } from '../../../common/utils/storage-quantity.util';
import { parseCpuMillis } from '../../infrastructure/clusters/utils/rebuild-scope.util';
import type { SandboxQuota } from '../../sandbox/constants/sandbox-quota.manifest';
import type { ApplicationEntity } from '../entities/application.entity';
import type { ApplicationResources } from '../interfaces/source-config.interface';
import { POOLER_RESOURCES } from './db-pooler.core';

/** CPU in millicores, memory in bytes. */
export interface Footprint {
  cpuRequest: number;
  cpuLimit: number;
  memoryRequest: number;
  memoryLimit: number;
}

export type AreaQuota = Pick<
  SandboxQuota,
  | 'cpuRequest'
  | 'cpuLimit'
  | 'memoryRequest'
  | 'memoryLimit'
  | 'defaultContainerCpu'
  | 'defaultContainerMemory'
  | 'defaultContainerCpuRequest'
  | 'defaultContainerMemoryRequest'
  | 'maxContainerCpu'
  | 'maxContainerMemory'
>;

export type StackMember = Pick<ApplicationEntity, 'id' | 'resources'> &
  Partial<
    Pick<ApplicationEntity, 'replicas' | 'scaling' | 'companions' | 'pooler'>
  >;

/** The part of a running pod the quota counts. */
export interface PodInArea {
  spec?: {
    containers?: ContainerInArea[];
    initContainers?: ContainerInArea[];
  };
  status?: { phase?: string };
}

interface ContainerInArea {
  resources?: {
    requests?: Record<string, string>;
    limits?: Record<string, string>;
  };
}

interface Declared {
  cpuRequest?: string;
  cpuLimit?: string;
  memoryRequest?: string;
  memoryLimit?: string;
}

const DIMENSIONS = [
  'cpuRequest',
  'cpuLimit',
  'memoryRequest',
  'memoryLimit',
] as const;
const NOTHING: Footprint = {
  cpuRequest: 0,
  cpuLimit: 0,
  memoryRequest: 0,
  memoryLimit: 0,
};
const MI = 1024 * 1024;
const HPA_DEFAULT_MAX = 5;

const each = (f: (d: (typeof DIMENSIONS)[number]) => number): Footprint =>
  Object.fromEntries(DIMENSIONS.map((d) => [d, f(d)])) as unknown as Footprint;
const plus = (a: Footprint, b: Footprint) => each((d) => a[d] + b[d]);
const larger = (a: Footprint, b: Footprint) =>
  each((d) => Math.max(a[d], b[d]));
const times = (a: Footprint, k: number) => each((d) => a[d] * k);
const sum = (items: Footprint[]) =>
  items.reduce((total, item) => plus(total, item), NOTHING);
const peak = (items: Footprint[], floor: Footprint) =>
  items.reduce((top, item) => larger(top, item), floor);

const cpu = (value?: string) => parseCpuMillis(value);
const bytes = (value?: string) => parseStorageQuantityToBytes(value);

function amount(
  value: string | undefined,
  fallback: string,
  parse: (v?: string) => number,
): number {
  const parsed = value ? parse(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : parse(fallback);
}

function containerOf(declared: Declared, quota: AreaQuota): Footprint {
  const cpuLimit = Math.min(
    amount(declared.cpuLimit, quota.defaultContainerCpu, cpu),
    cpu(quota.maxContainerCpu),
  );
  const memoryLimit = Math.min(
    amount(declared.memoryLimit, quota.defaultContainerMemory, bytes),
    bytes(quota.maxContainerMemory),
  );
  return {
    cpuLimit,
    memoryLimit,
    cpuRequest: Math.min(
      amount(declared.cpuRequest, quota.defaultContainerCpuRequest, cpu),
      cpuLimit,
    ),
    memoryRequest: Math.min(
      amount(
        declared.memoryRequest,
        quota.defaultContainerMemoryRequest,
        bytes,
      ),
      memoryLimit,
    ),
  };
}

const declaredOf = (resources?: ApplicationResources): Declared => ({
  cpuRequest: resources?.cpu?.request,
  cpuLimit: resources?.cpu?.limit,
  memoryRequest: resources?.memory?.request,
  memoryLimit: resources?.memory?.limit,
});

/** A pod counts its containers together, or its largest init container when that is more. */
export function podOf(member: StackMember, quota: AreaQuota): Footprint {
  const companions = member.companions ?? {};
  const running = sum(
    [declaredOf(member.resources), ...(companions.sidecars ?? [])].map((c) =>
      containerOf(c, quota),
    ),
  );
  return peak(
    (companions.initContainers ?? []).map((c) => containerOf(c, quota)),
    running,
  );
}

export function copiesOf(member: StackMember): number {
  const scaling = member.scaling;
  const most = scaling?.enabled
    ? (scaling.queue?.max ??
      scaling.horizontal?.max ??
      scaling.maxReplicas ??
      HPA_DEFAULT_MAX)
    : 1;
  return Math.max(1, member.replicas ?? 1, most);
}

export function poolerOf(member: StackMember): Footprint {
  const pooler = member.pooler;
  if (!pooler?.enabled || pooler.suspended) return NOTHING;
  return times(
    {
      cpuRequest: cpu(POOLER_RESOURCES.requests.cpu),
      cpuLimit: cpu(POOLER_RESOURCES.limits.cpu),
      memoryRequest: bytes(POOLER_RESOURCES.requests.memory),
      memoryLimit: bytes(POOLER_RESOURCES.limits.memory),
    },
    pooler.replicas ?? 1,
  );
}

function scaled(container: Footprint, share: Footprint): Declared {
  const whole = (value: number) => Math.max(1, Math.floor(value));
  const cpuLimit = whole(container.cpuLimit * share.cpuLimit);
  const memoryLimit = whole((container.memoryLimit * share.memoryLimit) / MI);
  return {
    cpuRequest: `${Math.min(cpuLimit, whole(container.cpuRequest * share.cpuRequest))}m`,
    cpuLimit: `${cpuLimit}m`,
    memoryRequest: `${Math.min(memoryLimit, whole((container.memoryRequest * share.memoryRequest) / MI))}Mi`,
    memoryLimit: `${memoryLimit}Mi`,
  };
}

/** What the pods already in an area hold against its quota, counted the way the quota counts them. */
export function areaInUse(pods: PodInArea[]): Footprint {
  const of = (c: ContainerInArea): Footprint => ({
    cpuRequest: cpu(c.resources?.requests?.cpu),
    cpuLimit: cpu(c.resources?.limits?.cpu),
    memoryRequest: bytes(c.resources?.requests?.memory),
    memoryLimit: bytes(c.resources?.limits?.memory),
  });
  return sum(
    pods
      .filter((p) => !['Succeeded', 'Failed'].includes(p.status?.phase ?? ''))
      .map((p) =>
        peak(
          (p.spec?.initContainers ?? []).map(of),
          sum((p.spec?.containers ?? []).map(of)),
        ),
      ),
  );
}

/**
 * The application as a guest's area can run it, with every container's
 * guarantee and ceiling written out.
 *
 * The area's quota counts all its applications together, and the components of
 * a stack deploy one by one: fitting each alone would let the first take the
 * area and leave the last refused. So the whole area is shared in proportion
 * to what each component declares, whichever deploys first. What the other
 * pods hold right now (`othersInUse`) also bounds it, so a component added
 * later, or one that grew, starts with the room that is left instead of being
 * refused, and a redeploy always finds the room its own pods leave. A container
 * that declares nothing gets the area's default; none passes the per-container
 * maximum. The application's own pooler is left out of `othersInUse` and
 * subtracted here: on a first install it is not running yet, and its room would
 * otherwise be given away.
 */
export function fitStackToArea<T extends StackMember>(
  app: T,
  neighbours: StackMember[],
  quota: AreaQuota,
  othersInUse: Footprint | null = null,
): T {
  const members = [app, ...neighbours.filter((n) => n.id !== app.id)];
  const wanted = sum(members.map((m) => times(podOf(m, quota), copiesOf(m))));
  const held = sum(members.map(poolerOf));
  const own = times(podOf(app, quota), copiesOf(app));
  const taken = othersInUse && plus(othersInUse, poolerOf(app));
  const area: Footprint = {
    cpuRequest: cpu(quota.cpuRequest),
    cpuLimit: cpu(quota.cpuLimit),
    memoryRequest: bytes(quota.memoryRequest),
    memoryLimit: bytes(quota.memoryLimit),
  };
  const share = each((d) => {
    const ofStack = Math.max(area[d] - held[d], 0) / wanted[d];
    const ofRoom = taken ? Math.max(area[d] - taken[d], 0) / own[d] : 1;
    return Math.min(1, ofStack, ofRoom);
  });
  const fit = <C extends Declared>(c: C): C => ({
    ...c,
    ...scaled(containerOf(c, quota), share),
  });
  const main = fit(declaredOf(app.resources));
  const companions = app.companions && {
    ...app.companions,
    ...(app.companions.sidecars && {
      sidecars: app.companions.sidecars.map(fit),
    }),
    ...(app.companions.initContainers && {
      initContainers: app.companions.initContainers.map(fit),
    }),
  };
  return {
    ...app,
    resources: {
      ...app.resources,
      cpu: { request: main.cpuRequest, limit: main.cpuLimit },
      memory: { request: main.memoryRequest, limit: main.memoryLimit },
    },
    ...(companions && { companions }),
  };
}
