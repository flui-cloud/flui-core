import { ApplicationExposure } from '../../applications/enums/application-exposure.enum';
import { DEPLOY_OVERRIDES_METADATA_KEY } from '../../applications/utils/deploy-overrides.util';
import {
  ENDPOINT_GATEWAY_METADATA_KEY,
  wantsNoAddress,
} from '../../applications/utils/endpoint-spec.util';
import { EndpointType } from '../../dns/enums/endpoint-type.enum';
import type { EndpointGatewayConfig } from '../../dns/interfaces/endpoint-gateway-config.interface';
import { invalidGatewayCidrs } from '../../dns/validators/gateway-cidr.validator';
import { renderText, renderTree } from './copy-text.core';
import type { SnapshotComponent } from './stack-snapshot.core';

/** What a permanent copy of a component answers on once it runs. */
export type CloneAddress =
  /** Only inside: what it is in the original, or what its manifest says. */
  | { kind: 'none' }
  /** Installed from the catalog, which gives a copy no address by itself. */
  | { kind: 'catalog' }
  /** A new address, created with these access rules. */
  | { kind: 'new'; rules: EndpointGatewayConfig | null }
  /** Rules its new address could not be created with, so it gets none. */
  | { kind: 'closed'; why: string; rules: EndpointGatewayConfig | null };

/** `signIn`: whether the cluster of the copy can ask people to sign in. */
export function cloneAddressOf(
  { install, configuration, addresses }: SnapshotComponent,
  signIn: boolean,
): CloneAddress {
  const { exposure, metadata } = configuration as {
    exposure?: string;
    metadata?: Record<string, unknown>;
  };
  const open = addresses.filter((a) => a.type !== EndpointType.INTERNAL);
  if (install) {
    return exposure === ApplicationExposure.PUBLIC || open.length
      ? { kind: 'catalog' }
      : { kind: 'none' };
  }
  if (exposure !== ApplicationExposure.PUBLIC || wantsNoAddress(metadata)) {
    return { kind: 'none' };
  }
  const known = new Map(
    open.map((address) => {
      const rules = rulesOf(address);
      return [JSON.stringify(rules), rules];
    }),
  );
  const [rules = null, ...others] = known.values();
  if (others.length) {
    return {
      kind: 'closed',
      why: 'its addresses in the original do not have the same access rules',
      rules: null,
    };
  }
  if (rules?.auth?.sso && !signIn) {
    return {
      kind: 'closed',
      why: 'people have to sign in to open it, and nothing on the cluster of the copy can ask them to: install the Flui Auth Proxy there first',
      rules,
    };
  }
  if (invalidGatewayCidrs(rules?.allowIps).length) {
    return {
      kind: 'closed',
      why: 'the list of IP addresses that may open it has entries that are not valid',
      rules: null,
    };
  }
  return { kind: 'new', rules };
}

/** What the row of the copy is recorded with, so that its address is never without its rules. */
export function withCloneAddress<
  T extends { exposure?: string; metadata?: Record<string, unknown> },
>(application: T, address: CloneAddress): T {
  if (address.kind !== 'new' && address.kind !== 'closed') return application;
  const metadata = {
    ...application.metadata,
    ...(address.rules
      ? { [ENDPOINT_GATEWAY_METADATA_KEY]: address.rules }
      : {}),
  };
  if (address.kind === 'new') return { ...application, metadata };
  const exposure = ApplicationExposure.INTERNAL;
  return {
    ...application,
    exposure,
    // Chosen, or the next release would go by the manifest and make it public.
    metadata: { ...metadata, [DEPLOY_OVERRIDES_METADATA_KEY]: { exposure } },
  };
}

/** Null when anybody may open all of it. Always written the same way, to be compared. */
function rulesOf({
  gateway,
  path,
}: SnapshotComponent['addresses'][number]): EndpointGatewayConfig | null {
  const { auth, rateLimit, allowIps } = (renderTree(
    gateway,
    (text) => renderText(text, () => null) ?? '',
  ) ?? {}) as EndpointGatewayConfig;
  const rules: EndpointGatewayConfig = {
    ...(path && path !== '/' ? { path } : {}),
    ...(auth?.sso
      ? {
          auth: {
            sso: true,
            ...(auth.minRole ? { minRole: auth.minRole } : {}),
          },
        }
      : {}),
    ...(rateLimit
      ? {
          rateLimit: {
            average: rateLimit.average,
            ...(rateLimit.burst != null ? { burst: rateLimit.burst } : {}),
            ...(rateLimit.period ? { period: rateLimit.period } : {}),
          },
        }
      : {}),
    ...(allowIps?.length
      ? { allowIps: [...allowIps].sort((a, b) => a.localeCompare(b)) }
      : {}),
  };
  return Object.keys(rules).length ? rules : null;
}
