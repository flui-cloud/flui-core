import { InventoryItem } from './inventory.core';

/**
 * The findings Flui publishes for the images a release can run, matched in its
 * CI every day and served as a static file. An installation downloads it and
 * sends nothing back.
 */
export const VULNERABILITY_FEED_FORMAT = 'flui.vulnerabilities/v1';

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'unknown';

export interface Finding {
  id: string;
  severity: Severity;
  package: string;
  installed: string;
  fixedIn: string | null;
  /** Listed by CISA as exploited in the wild. */
  kev: boolean;
  /** Flui's OpenVEX judgement that this image is not affected, with its reason. */
  notAffected?: { justification: string; statement: string };
}

export interface VulnerabilityFeed {
  format: typeof VULNERABILITY_FEED_FORMAT;
  generatedAt: string;
  images: Record<string, { image: string; findings: Finding[] }>;
}

export interface ImageFindings {
  group: InventoryItem['group'];
  namespace: string;
  component: string;
  container: string;
  image: string;
  digest: string | null;
  /** False when the feed has never seen this build: nothing is known, not nothing is wrong. */
  assessed: boolean;
  findings: Finding[];
}

export interface VulnerabilityReport {
  feedGeneratedAt: string | null;
  summary: Record<Severity, number> & { kev: number; notAssessed: number };
  images: ImageFindings[];
}

const ORDER: Severity[] = ['critical', 'high', 'medium', 'low', 'unknown'];

export function isVulnerabilityFeed(body: unknown): body is VulnerabilityFeed {
  const f = body as VulnerabilityFeed;
  return (
    !!f &&
    f.format === VULNERABILITY_FEED_FORMAT &&
    typeof f.images === 'object'
  );
}

export function matchInventory(
  items: InventoryItem[],
  feed: VulnerabilityFeed | null,
): VulnerabilityReport {
  const summary = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    unknown: 0,
    kev: 0,
    notAssessed: 0,
  };
  const images = items.map((item) => {
    const entry = item.digest ? feed?.images[item.digest] : undefined;
    const findings = [...(entry?.findings ?? [])].sort(
      (a, b) =>
        Number(!!a.notAffected) - Number(!!b.notAffected) ||
        Number(b.kev) - Number(a.kev) ||
        ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity) ||
        a.id.localeCompare(b.id),
    );
    if (!entry) summary.notAssessed += 1;
    for (const f of findings) {
      if (f.notAffected) continue;
      summary[f.severity] += 1;
      if (f.kev) summary.kev += 1;
    }
    return {
      group: item.group,
      namespace: item.namespace,
      component: item.component,
      container: item.container,
      image: item.image,
      digest: item.digest,
      assessed: !!entry,
      findings,
    };
  });
  return { feedGeneratedAt: feed?.generatedAt ?? null, summary, images };
}
