import { MaintenanceWindow, nextSlot } from './maintenance-window.core';

/** How long before a window opens the people whose applications it touches hear of it. */
export const NOTICE_LEAD_MS = 24 * 60 * 60_000;

export interface PlannedWork {
  /** Servers that restart to finish installing their updates. */
  reboots: number;
  /** Servers whose cluster software restarts to apply its settings. */
  softwareRestarts: number;
  /** Changes held for the window on the applications the notice is for. */
  held: number;
}

export interface MaintenanceNotice {
  clusterId: string;
  state: 'upcoming' | 'open';
  opensAt: string;
  closesAt: string;
  timezone: string;
  planned: string[];
  /** What the people the notice is for will notice, without the time. */
  effect: string;
  says: string;
}

/**
 * What the people whose applications run on a cluster are told about its next
 * window: only when the window will do something, and from a day before it
 * opens until the work is done. A window with nothing to do restarts nothing,
 * and a notice for it every day would teach people to ignore the one that
 * matters.
 */
export function maintenanceNotice(input: {
  clusterId: string;
  window: MaintenanceWindow | null | undefined;
  planned: PlannedWork;
  now: Date;
  leadMs?: number;
}): MaintenanceNotice | null {
  const { window, planned, now } = input;
  if (!window) return null;
  const lines = plannedLines(planned);
  if (!lines.length) return null;
  const slot = nextSlot(window, now);
  if (!slot) return null;
  const open = slot.start <= now;
  const lead = input.leadMs ?? NOTICE_LEAD_MS;
  if (!open && slot.start.getTime() - now.getTime() > lead) return null;

  const zone = window.timezone;
  const effect = effectOf(planned);
  const until = `${clock(slot.end, zone)} ${zone}`;
  const span = `${day(slot.start, zone)}, ${clock(slot.start, zone)}–${until}`;
  return {
    clusterId: input.clusterId,
    state: open ? 'open' : 'upcoming',
    opensAt: slot.start.toISOString(),
    closesAt: slot.end.toISOString(),
    timezone: zone,
    planned: lines,
    effect,
    says: open
      ? `Maintenance until ${until}: ${effect}.`
      : `Maintenance on ${span}: ${effect}.`,
  };
}

export function plannedLines(planned: PlannedWork): string[] {
  const lines: string[] = [];
  if (planned.reboots === 1) {
    lines.push('A server restarts to finish installing its security updates.');
  } else if (planned.reboots > 1) {
    lines.push(
      `${planned.reboots} servers restart, one at a time, to finish installing their security updates.`,
    );
  }
  if (planned.softwareRestarts === 1) {
    lines.push(
      'The cluster software restarts on a server to keep memory aside for the system.',
    );
  } else if (planned.softwareRestarts > 1) {
    lines.push(
      `The cluster software restarts on ${planned.softwareRestarts} servers, one at a time, to keep memory aside for the system.`,
    );
  }
  if (planned.held === 1) {
    lines.push('A change held for the window is applied.');
  } else if (planned.held > 1) {
    lines.push(`${planned.held} changes held for the window are applied.`);
  }
  return lines;
}

function effectOf(planned: PlannedWork): string {
  if (planned.reboots) {
    return 'your applications may stop for a few minutes while a server restarts';
  }
  if (planned.softwareRestarts) return 'your applications may restart once';
  return 'the changes held for it are applied';
}

function clock(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
}

function day(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(at);
}
