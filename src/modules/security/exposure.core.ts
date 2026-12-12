import { repositoryOf } from '../../common/utils/image-repository';
import { REBUILT_IMAGE_UPSTREAMS } from '../../config/rebuilt-images.config';
import { ComponentGroup } from './inventory.core';
import {
  Finding,
  ImageFindings,
  VulnerabilityFeed,
} from './vulnerabilities.core';

export { repositoryOf };

export type SecurityState = 'ok' | 'attention' | 'act' | 'not-set-up';

/**
 * Who a running image waits on, after the rule decided on 3 December: Flui's
 * own and Flui-rebuilt images are Flui's to fix whenever a fix exists; a
 * third-party image counts as open only when an image that fixes it can
 * already be had, which for an installation means a Flui release ships it.
 */
export type ExposureFix = 'platform-update' | 'flui' | 'upstream' | 'none';

export interface ExposureItem {
  component: string;
  group: ComponentGroup;
  /** The image as the workload asked for it, without its digest. */
  image: string;
  /** Tag, or the short digest of an image pinned by digest only. */
  running: string;
  clusters: string[];
  exploited: number;
  critical: number;
  criticalWithFix: number;
  fix: ExposureFix;
  /** The Flui release that ships the fixed image, for a platform update. */
  fixVersion: string | null;
  /** Counts for the page: a fix exists and it is Flui's or the person's to apply. */
  open: boolean;
}

export interface ExposureBlock {
  state: SecurityState;
  reason: string;
  findingsAt: string | null;
  exploited: number;
  exploitedImages: number;
  criticalWithFix: number;
  update: { version: string; fixes: number } | null;
  /** Platform, system and catalog images the findings do not cover. */
  notAssessed: number;
  unreachableClusters: string[];
  items: ExposureItem[];
}

export interface ClusterFindings {
  clusterName: string;
  images: ImageFindings[] | null;
}

export interface AvailableRelease {
  version: string;
  /** Every image the release runs: Flui's by tag, third-party by tag and digest. */
  images: string[];
}

const FLUI_REPOSITORY = 'ghcr.io/flui-cloud/';

/** The repository itself, or Flui's rebuild that stands in for it. */
function standsFor(candidate: string, running: string): boolean {
  return (
    candidate === running || REBUILT_IMAGE_UPSTREAMS[candidate] === running
  );
}

function tagOf(ref: string): string | null {
  const name = ref.split('@')[0];
  const slash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  return colon > slash ? name.slice(colon + 1) : null;
}

function digestOfRef(ref: string): string | null {
  const match = /sha256:[a-f0-9]{64}/.exec(ref);
  return match ? match[0] : null;
}

/** A finding Flui has declared the image not affected by counts for nothing. */
const counts = (all: Finding[]) => {
  const findings = all.filter((f) => !f.notAffected);
  const critical = findings.filter((f) => f.severity === 'critical');
  return {
    exploited: new Set(findings.filter((f) => f.kev).map((f) => f.id)).size,
    critical: critical.length,
    criticalWithFix: critical.filter((f) => f.fixedIn).length,
    exploitedWithFix: findings.filter((f) => f.kev && f.fixedIn).length,
  };
};

/** The findings of the image a release ships in place of this repository, if the feed has them. */
function releaseFindings(
  repository: string,
  release: AvailableRelease | null,
  feed: VulnerabilityFeed | null,
): Finding[] | null {
  if (!release || !feed) return null;
  for (const ref of release.images) {
    const candidate = repositoryOf(ref);
    if (!standsFor(candidate, repository)) continue;
    const digest = digestOfRef(ref);
    if (digest && feed.images[digest]) return feed.images[digest].findings;
    const tag = tagOf(ref);
    for (const entry of Object.values(feed.images)) {
      if (repositoryOf(entry.image) === candidate && tagOf(entry.image) === tag)
        return entry.findings;
    }
  }
  return null;
}

/**
 * The findings already carry every image Flui built for this release. The
 * feed only lists an image it pulled, so this holds once the release's tag
 * was pushed and its images are out, never on the commit that announced it.
 */
export function releasedIn(
  release: AvailableRelease,
  feed: VulnerabilityFeed | null,
): boolean {
  if (!feed) return false;
  const pulled = new Set(
    Object.values(feed.images).map((entry) => entry.image.split('@')[0]),
  );
  const own = release.images.filter((ref) => ref.startsWith(FLUI_REPOSITORY));
  return own.length > 0 && own.every((ref) => pulled.has(ref.split('@')[0]));
}

function fixOf(
  image: ImageFindings,
  c: ReturnType<typeof counts>,
  release: AvailableRelease | null,
  feed: VulnerabilityFeed | null,
): ExposureFix {
  const candidate = releaseFindings(repositoryOf(image.image), release, feed);
  if (candidate) {
    const next = counts(candidate);
    if (next.exploited + next.critical < c.exploited + c.critical)
      return 'platform-update';
  }
  const withFix = c.criticalWithFix + c.exploitedWithFix;
  if (repositoryOf(image.image).startsWith(FLUI_REPOSITORY) && withFix > 0)
    return 'flui';
  return withFix > 0 ? 'upstream' : 'none';
}

const FIX_ORDER: ExposureFix[] = [
  'platform-update',
  'flui',
  'upstream',
  'none',
];

/**
 * What runs with an exploited or critical vulnerability, across clusters, one
 * line per component and build. Customer images are left out of the verdict:
 * the findings only cover what Flui ships, so silence on them means unknown.
 */
export function buildExposure(
  clusters: ClusterFindings[],
  feed: VulnerabilityFeed | null,
  release: AvailableRelease | null,
): ExposureBlock {
  const items = new Map<string, ExposureItem>();
  let notAssessed = 0;
  const unreachableClusters: string[] = [];
  for (const cluster of clusters) {
    if (!cluster.images) {
      unreachableClusters.push(cluster.clusterName);
      continue;
    }
    for (const image of cluster.images) {
      if (!image.assessed) {
        if (image.group !== 'customer') notAssessed += 1;
        continue;
      }
      const c = counts(image.findings);
      if (c.exploited === 0 && c.critical === 0) continue;
      const key = `${image.component}|${image.digest ?? image.image}`;
      const known = items.get(key);
      if (known) {
        if (!known.clusters.includes(cluster.clusterName))
          known.clusters.push(cluster.clusterName);
        continue;
      }
      const fix = fixOf(image, c, release, feed);
      items.set(key, {
        component: image.component,
        group: image.group,
        image: image.image.split('@')[0],
        running: tagOf(image.image) ?? (image.digest ?? '').slice(7, 19),
        clusters: [cluster.clusterName],
        exploited: c.exploited,
        critical: c.critical,
        criticalWithFix: c.criticalWithFix,
        fix,
        fixVersion:
          fix === 'platform-update' ? (release?.version ?? null) : null,
        open: fix === 'platform-update' || fix === 'flui',
      });
    }
  }
  const list = [...items.values()].sort(
    (a, b) =>
      FIX_ORDER.indexOf(a.fix) - FIX_ORDER.indexOf(b.fix) ||
      b.exploited - a.exploited ||
      b.critical - a.critical ||
      a.component.localeCompare(b.component),
  );
  const fixes = list.filter((i) => i.fix === 'platform-update').length;
  const exploitedItems = list.filter((i) => i.exploited > 0);
  const block: ExposureBlock = {
    state: 'ok',
    reason:
      'Nothing that runs has an exploited vulnerability or a critical one with a fix',
    findingsAt: feed?.generatedAt ?? null,
    exploited: exploitedItems.reduce((n, i) => n + i.exploited, 0),
    exploitedImages: exploitedItems.length,
    criticalWithFix: list
      .filter((i) => i.open)
      .reduce((n, i) => n + i.criticalWithFix, 0),
    update: release && fixes > 0 ? { version: release.version, fixes } : null,
    notAssessed,
    unreachableClusters,
    items: list,
  };
  const fluiOpen = list.filter((i) => i.fix === 'flui').length;
  const waiting = exploitedItems.filter((i) => !i.open).length;
  if (!feed) {
    block.state = 'attention';
    block.reason = 'The vulnerability findings could not be read';
  } else if (fixes > 0) {
    block.state = 'act';
    block.reason = `Flui ${release?.version} fixes ${fixes} of the images that run`;
  } else if (fluiOpen > 0) {
    block.state = 'attention';
    block.reason = `Flui is preparing fixed builds for ${fluiOpen} image${fluiOpen === 1 ? '' : 's'}`;
  } else if (waiting > 0) {
    block.state = 'attention';
    block.reason = `${waiting} image${waiting === 1 ? ' with an exploited vulnerability waits' : 's with an exploited vulnerability wait'} for a fixed build upstream`;
  } else if (unreachableClusters.length > 0) {
    block.state = 'attention';
    block.reason = `${unreachableClusters.length} cluster${unreachableClusters.length === 1 ? '' : 's'} could not be read`;
  }
  return block;
}
