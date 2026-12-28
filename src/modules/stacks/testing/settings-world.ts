import type { EgressPolicy } from '../../infrastructure/egress/egress-policy.core';
import { InstanceSettingsService } from '../services/instance-settings.service';

/** The real service, over a cluster whose servers and administrators a test says. */
export function settingsWorld() {
  const place = {
    own: ['10.42.0.0/16', '10.43.0.0/16', '10.0.0.0/16'],
    servers: ['198.51.100.200'],
    policy: null as EgressPolicy | null,
    /** Who manages the cluster itself. */
    managers: new Set<string>(),
  };
  const settings = new InstanceSettingsService(
    { closedOn: async () => place } as never,
    {
      findOne: async () => ({ id: 'c1', name: 'lab', provider: 'hetzner' }),
    } as never,
    {
      check: async (
        { userId }: { userId: string },
        _permission: string,
        at: { projectId?: string },
      ) => !at.projectId && place.managers.has(userId),
    } as never,
  );
  return { place, settings };
}
