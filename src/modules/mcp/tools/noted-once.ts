/** Without `notes` wherever `noted` is beside it: that one holds their words too, each with its code. */
export function notedOnce(data: unknown): unknown {
  if (Array.isArray(data)) return data.map(notedOnce);
  if (!data || typeof data !== 'object' || data instanceof Date) {
    return data;
  }
  return Object.fromEntries(
    Object.entries(data)
      .filter(([key]) => key !== 'notes' || !('noted' in data))
      .map(([key, value]) => [key, notedOnce(value)]),
  );
}
