/**
 * The rules name the edge route (`flui-system-flui-api-3000@kubernetes`); once
 * the alert is matched to its application, people read the application's name.
 */
export function namedAfterApplication(
  annotations: Record<string, string>,
  service?: string,
  slug?: string,
): Record<string, string> {
  if (!service || !slug) return annotations;
  return Object.fromEntries(
    Object.entries(annotations).map(([key, value]) => [
      key,
      typeof value === 'string' ? value.replaceAll(service, slug) : value,
    ]),
  );
}
