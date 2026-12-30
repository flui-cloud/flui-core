import { isReservedNamespace } from '../applications/utils/reserved-namespace.util';
import { APP_ID_LABEL } from '../applications/utils/app-remains';
import { ApplicationStatus } from '../applications/enums/application-status.enum';
import { CatalogInstallStatus } from '../catalog/enums/catalog-install-status.enum';
import { POOLER_OF_LABEL } from '../applications/utils/db-pooler.core';
import {
  COPY_SPACE_LABEL,
  SANDBOX_LABEL,
  isSystemNamespace,
} from '../infrastructure/egress/egress-policy.core';
import { PROJECT_LABEL } from '../projects/project-spaces.service';
import { byCodeUnit } from '../../common/utils/by-code-unit.util';

/** Anything younger may be on its way in or out right now, and is not judged. */
export const SETTLING_MS = 15 * 60 * 1000;

/** What an application is made of on a cluster, found by the label with its id. */
export const APPLICATION_KINDS = [
  'Deployment',
  'StatefulSet',
  'DaemonSet',
  'Service',
  'Ingress',
  'IngressRoute',
  'ConfigMap',
  'Secret',
  'PersistentVolumeClaim',
  'HorizontalPodAutoscaler',
  'Certificate',
  'Job',
  'CronJob',
] as const;

/** Longer than any load of a backup takes, with its wait for room and what is kept of it afterwards. */
const COPY_SPACE_MS = 2 * 24 * 60 * 60 * 1000;

export type LeftoverKind =
  | 'application-parts'
  | 'project-space'
  | 'copy-space'
  | 'service'
  | 'install'
  | 'stopped-removal';

export interface Leftover {
  kind: LeftoverKind;
  /** The id the leftover still carries: application, project or install. */
  id: string;
  name: string;
  /** Where on the server it is, for what was found there. */
  space?: string;
  parts: string[];
  /** Null when Flui does not know. */
  holdsData: boolean | null;
  reason: string;
  suggestion: string;
}

export interface LiveObject {
  kind: string;
  name: string;
  namespace: string;
  labels: Record<string, string>;
  createdAt?: string | Date;
}

export interface LiveSpace {
  name: string;
  labels: Record<string, string>;
  createdAt?: string | Date;
}

export interface KnownApplication {
  id: string;
  name: string;
  status: ApplicationStatus;
  deletedAt?: Date | null;
  systemProtected?: boolean;
}

function settled(when: string | Date | undefined | null, now: Date): boolean {
  if (!when) return false;
  return now.getTime() - new Date(when).getTime() >= SETTLING_MS;
}

/** The id of the application an object says it belongs to. */
export function ownerOf(labels: Record<string, string>): string | undefined {
  return labels[APP_ID_LABEL] ?? labels[POOLER_OF_LABEL];
}

/** Spaces nothing in this listing is about: the platform's, Kubernetes' and the guests'. */
export function setAside(
  space: LiveSpace,
  guestSpaces: ReadonlySet<string>,
): boolean {
  return (
    isReservedNamespace(space.name) ||
    isSystemNamespace(space.labels) ||
    space.labels[SANDBOX_LABEL] !== undefined ||
    guestSpaces.has(space.name)
  );
}

/**
 * What runs on a cluster under the label of an application Flui no longer has.
 * An application still being deleted is not one of those: its deletion is open
 * and takes care of it.
 */
export function applicationLeftovers(
  objects: LiveObject[],
  spaces: LiveSpace[],
  applications: ReadonlyMap<string, KnownApplication>,
  guestSpaces: ReadonlySet<string>,
  now: Date,
): Leftover[] {
  const judged = new Set(
    spaces.filter((s) => !setAside(s, guestSpaces)).map((s) => s.name),
  );
  const byOwner = new Map<string, LiveObject[]>();
  for (const object of objects) {
    const owner = ownerOf(object.labels);
    if (!owner || !judged.has(object.namespace)) continue;
    const key = `${object.namespace}/${owner}`;
    byOwner.set(key, [...(byOwner.get(key) ?? []), object]);
  }

  const found: Leftover[] = [];
  for (const group of byOwner.values()) {
    const owner = ownerOf(group[0].labels);
    const app = applications.get(owner);
    if (app && (!app.deletedAt || app.systemProtected)) continue;
    if (app && !settled(app.deletedAt, now)) continue;
    if (group.some((object) => !settled(object.createdAt, now))) continue;
    found.push({
      kind: 'application-parts',
      id: owner,
      name: app?.name ?? group[0].name,
      space: group[0].namespace,
      parts: group.map((o) => `${o.kind}/${o.name}`).sort(byCodeUnit),
      // A volume that lost its label is not among the parts.
      holdsData:
        group.some(
          (o) => o.kind === 'PersistentVolumeClaim' || o.kind === 'StatefulSet',
        ) || null,
      reason: app
        ? `"${app.name}" was deleted, but these parts of it are still on the server.`
        : 'These parts belong to an application Flui has no record of.',
      suggestion:
        'Check that nothing uses them before removing them. Flui does not remove them by itself.',
    });
  }
  return found;
}

/** Spaces of projects that no longer exist. */
export function projectLeftovers(
  spaces: LiveSpace[],
  projectIds: ReadonlySet<string>,
  guestSpaces: ReadonlySet<string>,
  now: Date,
): Leftover[] {
  return spaces
    .filter((space) => !setAside(space, guestSpaces))
    .filter((space) => {
      const project = space.labels[PROJECT_LABEL];
      return project && !projectIds.has(project);
    })
    .filter((space) => settled(space.createdAt, now))
    .map((space) => ({
      kind: 'project-space' as const,
      id: space.labels[PROJECT_LABEL],
      name: space.name,
      space: space.name,
      parts: [],
      holdsData: null,
      reason: 'It was made for a project that no longer exists.',
      suggestion:
        'Look at what is still inside before removing it. Flui does not remove it by itself.',
    }));
}

/** Made to load one backup into a copy, and gone when that is over: one that stays has nobody left to remove it. */
export function copySpaceLeftovers(spaces: LiveSpace[], now: Date): Leftover[] {
  return spaces
    .filter(
      ({ labels, createdAt }) =>
        labels[COPY_SPACE_LABEL] &&
        createdAt &&
        now.getTime() - new Date(createdAt).getTime() >= COPY_SPACE_MS,
    )
    .map(({ name, labels }) => ({
      kind: 'copy-space' as const,
      id: labels[COPY_SPACE_LABEL],
      name,
      space: name,
      parts: [],
      holdsData: false,
      reason:
        'Flui made it to load a backup into a copy, which is over long since.',
      suggestion:
        'Nothing uses it any more, so it can be removed. Flui does not remove it by itself.',
    }));
}

/** A service that was set up for one application or install, and whether that one is gone. */
export interface OwnedService {
  installId: string;
  name: string;
  block: string;
  owner: string;
  ownerGoneAt: Date | null;
  status: CatalogInstallStatus;
  usedBy: string[];
  /** What kept Flui from knowing whether anything uses it. */
  unsure: string[];
}

export function serviceLeftovers(
  services: OwnedService[],
  now: Date,
): Leftover[] {
  return services
    .filter((s) => settled(s.ownerGoneAt, now))
    .filter((s) => s.status !== CatalogInstallStatus.UNINSTALLING)
    .filter((s) => !s.usedBy.length)
    .map((s) => ({
      kind: 'service' as const,
      id: s.installId,
      name: s.name,
      parts: [s.block],
      holdsData: true,
      reason: s.unsure.length
        ? `It was created for "${s.owner}", which was deleted. Flui cannot tell whether it is still used: ${s.unsure.join('; ')}.`
        : `It was created for "${s.owner}", which was deleted, and Flui found no other application using it. A connection made by number address, or set up inside another application or in its code, is not seen.`,
      suggestion: `It may still hold data. When you have what you need from it, uninstall "${s.name}".`,
    }));
}

export function installLeftovers(
  installs: Array<{
    id: string;
    displayName: string;
    goneAt: Date | null;
    components: KnownApplication[];
  }>,
  now: Date,
): Leftover[] {
  return installs
    .filter((install) => settled(install.goneAt, now))
    .map((install) => ({
      ...install,
      active: install.components.filter(
        (app) => !app.deletedAt && app.status !== ApplicationStatus.DELETING,
      ),
    }))
    .filter((install) => install.active.length)
    .map((install) => ({
      kind: 'install' as const,
      id: install.id,
      name: install.displayName,
      parts: install.active.map((app) => app.name),
      holdsData: null,
      reason: `"${install.displayName}" is recorded as removed, but some of its applications are still active.`,
      suggestion:
        'If they are not needed, delete them one by one from the applications list.',
    }));
}

/** Something still marked as being removed, and the last removal asked for it. */
export interface OpenRemoval {
  id: string;
  name: string;
  parts: string[];
  markedAt: Date | null;
  lastTouchedAt: Date | null;
  goesOnByItself: boolean;
}

/** Removals an earlier version left half way. They go on only when a person asks again. */
export function stoppedRemovals(
  removals: OpenRemoval[],
  now: Date,
): Leftover[] {
  return removals
    .filter((r) => !r.goesOnByItself)
    .filter((r) => settled(r.lastTouchedAt ?? r.markedAt, now))
    .map((r) => ({
      kind: 'stopped-removal' as const,
      id: r.id,
      name: r.name,
      parts: r.parts,
      holdsData: true,
      reason: `The removal of "${r.name}" was left open: an earlier version of Flui started it and never finished it.`,
      suggestion:
        'Delete it again to finish. Flui shows what goes with it, databases included, before it asks you to confirm.',
    }));
}
