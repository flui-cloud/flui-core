import type { ProjectItem } from './project-client';
import { resolveClusterRef } from './resolve-cluster';
import { StackClient, type Stack } from './stack-client';
import { StackPreviewClient } from './stack-preview-client';
import { findSavedStack } from './stack-refs';
import type { NameOfCluster } from './stack-preview-view';

export interface OpenedPreviews {
  previews: StackPreviewClient;
  project: ProjectItem;
  stack: Stack;
}

export async function openPreviews(
  stackRef: string,
  projectRef?: string,
): Promise<OpenedPreviews> {
  const stacks = StackClient.fromConfig();
  const project = await stacks.project(projectRef);
  const stack = findSavedStack(await stacks.list(project.id), stackRef);
  return { previews: StackPreviewClient.of(stacks), project, stack };
}

/** One that is gone, or that the caller may not see, stays an id. */
export async function clusterNames({
  clusterId,
  forks,
}: {
  clusterId?: string | null;
  forks?: { clusterId: string } | null;
}): Promise<NameOfCluster> {
  const names = new Map<string, string>();
  for (const id of new Set([clusterId, forks?.clusterId])) {
    if (!id) continue;
    const found = await resolveClusterRef(id).catch(() => null);
    if (found) names.set(id, found.name);
  }
  return (id) => names.get(id) ?? id;
}
