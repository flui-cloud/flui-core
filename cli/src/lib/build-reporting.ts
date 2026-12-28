export interface BuildReportingApp {
  id: string;
  name: string;
}

export interface BuildReportingView {
  repository: string | null;
  /** Absent from installations that do not check it. */
  connectionProblem?: string | null;
  needsRepair: boolean;
  applications: BuildReportingApp[];
  hiddenApplications: number;
}

export interface BuildReportingRepair {
  repaired: BuildReportingApp[];
  skipped: BuildReportingApp[];
}

/** Whether the builds of an application can report back, one line per entry. */
export function reportingLines(
  appName: string,
  view: BuildReportingView,
): string[] {
  if (view.connectionProblem) {
    return [
      view.connectionProblem,
      'Until then finished builds stay on record and are not released.',
    ];
  }
  if (!view.repository) {
    return [`${appName} is not built from a connected repository.`];
  }
  if (!view.needsRepair) {
    return [`No conflicting build secret found on ${view.repository}.`];
  }
  return [
    `Applications of ${view.repository} share one build secret and expect different values of it.`,
    'The builds of some of them cannot tell Flui they have finished.',
    '',
    ...sharingLines(view),
  ];
}

function sharingLines(view: BuildReportingView): string[] {
  return [
    'Sharing the secret:',
    ...view.applications.map((app) => `  • ${app.name}`),
    ...(view.hiddenApplications
      ? [`  • ${view.hiddenApplications} more that you cannot see`]
      : []),
  ];
}

/** What to know before agreeing to a repair. */
export function repairWarningLines(view: BuildReportingView): string[] {
  return [
    ...(view.needsRepair ? [] : [...sharingLines(view), '']),
    `If another Flui installation deploys from ${view.repository}, its shared secret changes too,`,
    'and its builds stop reporting back until it is repaired there. Flui cannot tell whether there is one.',
  ];
}

export function repairLines(repair: BuildReportingRepair): string[] {
  if (repair.repaired.length === 0 && repair.skipped.length === 0) {
    return ['Nothing to repair: nothing was changed.'];
  }
  return [
    'Repaired:',
    ...repair.repaired.map((app) => `  ✓ ${app.name}`),
    ...(repair.skipped.length
      ? [
          '',
          'Left as they were, because their workflow does not read the shared secret:',
          ...repair.skipped.map((app) => `  • ${app.name}`),
          'Run "flui deploy" for each of them: it then gets a secret of its own.',
        ]
      : []),
  ];
}
