import type { ApplicationEntity } from '../entities/application.entity';
import { guestEgressBandwidth } from './guest-runtime';

/** What Flui knows about the temporary instance an application runs in, handed over at each deploy. */
export interface InstanceRuntime {
  /** Its code comes from somebody Flui has no reason to trust. */
  untrusted: boolean;
}

export interface RuntimeRules {
  /** No Kubernetes token, no privilege escalation, no raw sockets, the default syscall filter. */
  confined: boolean;
  /** The same for the containers that come with the application's own. */
  confinedCompanions: boolean;
  /** Nothing runs before the rules of its space are in force. */
  waitsForFence: boolean;
  /** UDP ports taken on the node, which are one per cluster. */
  hostPorts: boolean;
  /** The version running stops before the next one starts: both would write the same database. */
  stopFirst: boolean;
  egressBandwidth: string | null;
}

/**
 * How the platform makes a workload run, whatever the application declares:
 * a permanent one as it is, a guest's with every rule, a temporary instance's
 * with the ones that keep it away from the rest. Read from the application
 * itself, so no path that renders an instance can forget them.
 */
export function runtimeRulesOf(
  app: Pick<ApplicationEntity, 'securityContext' | 'stackInstanceId'>,
): RuntimeRules {
  const guest = !!app.securityContext?.guestBaseline;
  const instance = !!app.stackInstanceId;
  const untrusted = instance && !!app.securityContext?.instance?.untrusted;
  return {
    confined: guest || instance,
    confinedCompanions: instance,
    waitsForFence: instance,
    hostPorts: !guest && !instance,
    stopFirst: guest || instance,
    egressBandwidth: guest || untrusted ? guestEgressBandwidth() : null,
  };
}

/** The application as it is rendered in its instance; unchanged outside of one. */
export function withInstanceRuntime<
  T extends Pick<ApplicationEntity, 'stackInstanceId' | 'securityContext'>,
>(app: T, instance: InstanceRuntime | null): T {
  if (!app.stackInstanceId || !instance) return app;
  return { ...app, securityContext: { ...app.securityContext, instance } };
}
