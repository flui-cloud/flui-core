const HOUR_MINUTES = 60;

function hoursFrom(name: string, fallback: number): number {
  const hours = Number(process.env[name]);
  return (
    (Number.isFinite(hours) && hours > 0 ? hours : fallback) * HOUR_MINUTES
  );
}

/** The longest an approved request lasts; an owner shortens it, never lengthens it. */
export function maxRequestMinutes(): number {
  return hoursFrom('FLUI_ACCESS_REQUEST_MAX_HOURS', 8);
}

/** How long a request waits for an answer before it lapses. */
export function pendingMinutes(): number {
  return hoursFrom('FLUI_ACCESS_REQUEST_PENDING_HOURS', 24);
}

export function requestLapsesAt(createdAt: Date): Date {
  return new Date(createdAt.getTime() + pendingMinutes() * 60_000);
}
