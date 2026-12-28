import { createHash } from 'node:crypto';
import type { EndpointGatewayConfig } from '../../dns/interfaces/endpoint-gateway-config.interface';
import { normalizeRoutePath } from '../../dns/utils/route-host-sharing.util';
import { IAM_ROLE } from '../../iam/constants/iam-roles';
import { renderTree, renderText } from '../core/copy-text.core';
import { shorten } from '../core/stack-instance-names.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../core/stack-snapshot.core';

/** Leaves room for the suffix in a name that also ends up inside other names. */
const NAME_MAX = 43;

/** What an address is named after: the stack and what the instance was asked for. */
export interface AddressOwner {
  stackId: string;
  /** The same pull request gives the same key, and so the same addresses. */
  originKey: string;
}

/** One place where an application of the instance answers. */
export interface InstanceRoute {
  component: string;
  host: string;
  path: string;
  port: number;
  gateway: EndpointGatewayConfig;
}

/** The public hosts of a stack, each with the component it is named after: the one at its root. */
export function hostsOf(
  snapshot: Pick<StackSnapshot, 'components'>,
): Array<{ from: string; component: SnapshotComponent }> {
  const found = snapshot.components
    .flatMap((component) =>
      component.addresses.map(({ host, path }) => ({
        from: host.toLowerCase(),
        path: normalizeRoutePath(path),
        component,
      })),
    )
    .sort(
      (a, b) =>
        a.path.length - b.path.length ||
        a.path.localeCompare(b.path) ||
        a.component.name.localeCompare(b.component.name),
    );
  const hosts = new Map<string, SnapshotComponent>();
  for (const { from, component } of found) {
    if (!hosts.has(from)) hosts.set(from, component);
  }
  return [...hosts].map(([from, component]) => ({ from, component }));
}

/**
 * The first part of an address. It says nothing about the instance's code, so
 * a pull request opened again answers where it did before.
 */
export function addressLabel(
  componentName: string,
  from: string,
  { stackId, originKey }: AddressOwner,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([stackId, originKey, from]))
    .digest('hex')
    .slice(0, 8);
  return `${shorten(componentName, NAME_MAX)}-${digest}`;
}

/** The rules of the source, always behind a sign-in: a temporary instance is only open to everybody when somebody asked for it. */
export function protectedBy(
  source: EndpointGatewayConfig | null,
  path: string,
): EndpointGatewayConfig {
  return {
    ...source,
    path: path === '/' ? undefined : path,
    auth: { sso: true, minRole: source?.auth?.minRole ?? IAM_ROLE.VIEWER },
  };
}

/** The rules of the source, without anybody being asked who they are. */
export const openedAs = (
  { rateLimit, allowIps }: EndpointGatewayConfig,
  path: string,
): EndpointGatewayConfig => ({
  ...(path === '/' ? {} : { path }),
  ...(rateLimit ? { rateLimit } : {}),
  ...(allowIps ? { allowIps } : {}),
});

export const isProtected = (
  gateway: EndpointGatewayConfig | null | undefined,
): boolean => !!gateway?.auth?.sso && !!gateway.auth.minRole;

export function routesOf(
  snapshot: Pick<StackSnapshot, 'components'>,
  addresses: Record<string, string>,
  /** Only where `opensToAnybody` says so of the instance. */
  open = false,
): InstanceRoute[] {
  return snapshot.components.flatMap((component) =>
    component.addresses.flatMap((address) => {
      const host = addresses[address.host.toLowerCase()];
      if (!host) return [];
      const path = normalizeRoutePath(address.path);
      const gateway = renderTree(address.gateway, (text) => {
        const value = renderText(text, () => null);
        if (value !== null) return value;
        throw new Error(
          `The settings of ${address.host} name something of the original stack.`,
        );
      }) as EndpointGatewayConfig | null;
      return [
        {
          component: component.name,
          host,
          path,
          port: address.port,
          gateway: open
            ? openedAs(gateway ?? {}, path)
            : protectedBy(gateway, path),
        },
      ];
    }),
  );
}
