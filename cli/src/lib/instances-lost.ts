import type { ApiClient, ApiError } from './api-client';

interface DeletionPreview {
  temporaryInstances: { name: string }[];
}

/** The temporary instances a cluster takes along, as lines to show before asking. */
export async function instancesLost(
  api: Pick<ApiClient, 'get'>,
  clusterId: string,
): Promise<string[]> {
  let preview: DeletionPreview;
  try {
    preview = await api.get<DeletionPreview>(
      `/infrastructure/clusters/${clusterId}/deletion-preview`,
    );
  } catch (error) {
    // An API from before temporary instances has none to lose.
    if ((error as Partial<ApiError>).statusCode === 404) return [];
    return [
      '\n  Could not read which temporary instances run on it: any there are lost too.',
    ];
  }
  const names = preview.temporaryInstances.map((i) => i.name);
  if (!names.length) return [];
  return [
    '\n  These temporary instances run on it and are lost with it:',
    ...names.map((name) => `    • ${name}`),
  ];
}
