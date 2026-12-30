import type { ProjectItem } from './project-client';
import { StackClient, type Stack } from './stack-client';
import { StackPreviewClient } from './stack-preview-client';
import { findSavedStack } from './stack-refs';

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
