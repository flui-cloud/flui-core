const UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * `30m`, `2h` and `7d` count back from `now`; anything else must be a date.
 */
export function logsSince(value: string, now = Date.now()): string {
  const relative = /^(\d+)([mhd])$/.exec(value.trim());
  if (relative) {
    return new Date(
      now - Number(relative[1]) * UNIT_MS[relative[2]],
    ).toISOString();
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) {
    throw new TypeError(
      `--since ${value}: give a duration such as 30m, 2h or 7d, or a date such as 2026-12-20T09:00:00Z.`,
    );
  }
  return at.toISOString();
}
