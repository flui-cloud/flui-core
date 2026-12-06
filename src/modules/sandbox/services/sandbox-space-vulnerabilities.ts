import type {
  Severity,
  VulnerabilityReport,
} from '../../security/vulnerabilities.core';

type Counted = Exclude<Severity, 'unknown'>;

export interface SpaceImageVulnerabilities {
  component: string;
  image: string;
  /** False when the feed has never seen this build: nothing is known, not nothing wrong. */
  assessed: boolean;
  counts: Record<Counted, number> & { kev: number; fixable: number };
}

export interface SpaceVulnerabilities {
  feedGeneratedAt: string | null;
  summary: Record<Counted, number> & { kev: number; notAssessed: number };
  images: SpaceImageVulnerabilities[];
}

const COUNTED: readonly Counted[] = ['critical', 'high', 'medium', 'low'];

/**
 * The cluster's report cut to one guest's namespace and counted again: the
 * images of the other guests and of the platform are not theirs to read.
 */
export function spaceVulnerabilities(
  report: Pick<VulnerabilityReport, 'feedGeneratedAt' | 'images'>,
  namespace: string,
): SpaceVulnerabilities {
  const summary = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    kev: 0,
    notAssessed: 0,
  };
  const images = report.images
    .filter((image) => image.namespace === namespace)
    .map((image) => {
      const counts = {
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
        kev: 0,
        fixable: 0,
      };
      for (const finding of image.findings) {
        if (finding.notAffected) continue;
        if ((COUNTED as readonly string[]).includes(finding.severity)) {
          counts[finding.severity as Counted] += 1;
        }
        if (finding.kev) counts.kev += 1;
        if (finding.fixedIn) counts.fixable += 1;
      }
      if (!image.assessed) summary.notAssessed += 1;
      for (const s of COUNTED) summary[s] += counts[s];
      summary.kev += counts.kev;
      return {
        component: image.component,
        image: image.image,
        assessed: image.assessed,
        counts,
      };
    });
  return { feedGeneratedAt: report.feedGeneratedAt, summary, images };
}
