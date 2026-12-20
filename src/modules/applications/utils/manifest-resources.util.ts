import type { ApplicationResources } from '../interfaces/source-config.interface';

interface ManifestResourceSpec {
  cpu?: string;
  memory?: string;
}

export interface ManifestResources {
  requests?: ManifestResourceSpec;
  limits?: ManifestResourceSpec;
}

function pair(
  request: string | undefined,
  limit: string | undefined,
): { request?: string; limit?: string } | undefined {
  if (request === undefined && limit === undefined) return undefined;
  return {
    ...(request !== undefined ? { request } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

/** `deploy.resources` of a flui.yaml, in the shape the application keeps and the workload is generated from. */
export function manifestResourcesToApplication(
  resources: ManifestResources | undefined,
): ApplicationResources | undefined {
  const cpu = pair(resources?.requests?.cpu, resources?.limits?.cpu);
  const memory = pair(resources?.requests?.memory, resources?.limits?.memory);
  if (!cpu && !memory) return undefined;
  return {
    ...(cpu ? { cpu } : {}),
    ...(memory ? { memory } : {}),
  };
}
