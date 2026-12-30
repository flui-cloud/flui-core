import { installIdOf } from '../../applications/services/application-grouping.core';
import type { GroupableApp } from '../../applications/services/application-grouping.core';

export enum StackLinkSource {
  /** Installed from the catalog together. */
  SAME_INSTALL = 'same-install',
  /** A service the application's manifest asks for. */
  ATTACHED_SERVICE = 'attached-service',
  /** A dependency chosen when installing from the catalog. */
  CATALOG_DEPENDENCY = 'catalog-dependency',
  /** A variable names the other application. */
  VARIABLE = 'variable',
}

export interface LinkedApp extends GroupableApp {
  clusterId: string;
  k8sNamespace: string;
  env?: Array<{
    name: string;
    value?: string | null;
    secret?: boolean;
    pending?: boolean;
    externalSecretRef?: { secretName: string } | null;
  }> | null;
}

export interface LinkedInstall {
  id: string;
  dependencyInstallIds?: string[] | null;
  dependencyChoices?: Array<{ existingApplicationId?: string }> | null;
}

export interface LinkedService {
  applicationId: string;
  bbApplicationId: string | null;
  catalogInstallId: string | null;
}

/** `from` uses `to`. Never carries what a variable holds, only its name. */
export interface StackLink {
  from: string;
  to: string;
  source: StackLinkSource;
  variable?: string;
}

/** The addresses Flui gives an application, alone or followed by where it runs. */
const APP_ADDRESS =
  /(?<![a-z0-9-])([a-z0-9][a-z0-9-]*?)-(?:svc|pooler|headless)(?:\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?))?(?![a-z0-9-])/gi;
const SECRET_SUFFIX = '-secret';

const place = (clusterId: string, namespace: string, slug: string): string =>
  `${clusterId}|${namespace}|${slug.toLowerCase()}`;

function placesNamedBy(app: LinkedApp, value: string): string[] {
  return [...value.matchAll(APP_ADDRESS)].map(([, slug, namespace]) =>
    place(app.clusterId, (namespace ?? app.k8sNamespace).toLowerCase(), slug),
  );
}

function variableLinks(
  app: LinkedApp,
  at: Map<string, string>,
  open: (sealed: string) => string | null,
): StackLink[] {
  return (app.env ?? []).flatMap((variable) => {
    const secret = variable.externalSecretRef?.secretName;
    let places: string[] = [];
    if (secret?.endsWith(SECRET_SUFFIX)) {
      const slug = secret.slice(0, -SECRET_SUFFIX.length);
      places = [place(app.clusterId, app.k8sNamespace, slug)];
    } else if (variable.value && !variable.pending) {
      const value = variable.secret ? open(variable.value) : variable.value;
      places = value ? placesNamedBy(app, value) : [];
    }
    return places.flatMap((key) => {
      const to = at.get(key);
      return to
        ? [
            {
              from: app.id,
              to,
              source: StackLinkSource.VARIABLE,
              variable: variable.name,
            },
          ]
        : [];
    });
  });
}

/**
 * What uses what among these applications, from what Flui already records.
 * `open` turns an encrypted value into what it holds, or null; the value is
 * matched here and goes no further.
 */
export function linksBetween(input: {
  apps: LinkedApp[];
  installs: LinkedInstall[];
  services: LinkedService[];
  open: (sealed: string) => string | null;
}): StackLink[] {
  const known = new Set(input.apps.map((a) => a.id));
  const at = new Map(
    input.apps.map((a) => [
      place(a.clusterId, a.k8sNamespace.toLowerCase(), a.slug),
      a.id,
    ]),
  );
  const ofInstall = new Map<string, string[]>();
  for (const app of input.apps) {
    const id = installIdOf(app);
    if (id) ofInstall.set(id, [...(ofInstall.get(id) ?? []), app.id]);
  }

  const links: StackLink[] = [
    ...input.services.flatMap((service) => {
      const targets = service.bbApplicationId
        ? [service.bbApplicationId]
        : (ofInstall.get(service.catalogInstallId ?? '') ?? []);
      return targets.map((to) => ({
        from: service.applicationId,
        to,
        source: StackLinkSource.ATTACHED_SERVICE,
      }));
    }),
    ...input.installs.flatMap((install) => {
      const targets = [
        ...(install.dependencyInstallIds ?? []).flatMap(
          (id) => ofInstall.get(id) ?? [],
        ),
        ...(install.dependencyChoices ?? []).flatMap((choice) =>
          choice.existingApplicationId ? [choice.existingApplicationId] : [],
        ),
      ];
      return (ofInstall.get(install.id) ?? []).flatMap((from) =>
        targets.map((to) => ({
          from,
          to,
          source: StackLinkSource.CATALOG_DEPENDENCY,
        })),
      );
    }),
    ...input.apps.flatMap((app) => variableLinks(app, at, input.open)),
  ];

  const seen = new Set<string>();
  return links.filter((link) => {
    const key = [link.from, link.to, link.source, link.variable].join('|');
    if (link.from === link.to || seen.has(key)) return false;
    seen.add(key);
    return known.has(link.from) && known.has(link.to);
  });
}

/**
 * The applications to propose with `start`: everything it uses, directly or
 * through what it uses, and whoever uses it. The other users of a shared
 * database are not followed, or one database would propose the whole project.
 */
export function relatedTo(
  start: string[],
  links: StackLink[],
): Map<string, StackLink[]> {
  const reasons = new Map<string, StackLink[]>();
  const reached = new Set(start);
  const note = (id: string, link: StackLink) =>
    reasons.set(id, [...(reasons.get(id) ?? []), link]);

  const queue = [...start];
  while (queue.length > 0) {
    const from = queue.shift();
    for (const link of links) {
      if (link.from !== from || start.includes(link.to)) continue;
      note(link.to, link);
      if (reached.has(link.to)) continue;
      reached.add(link.to);
      queue.push(link.to);
    }
  }
  for (const link of links) {
    if (start.includes(link.to) && !start.includes(link.from)) {
      note(link.from, link);
    }
  }
  return reasons;
}
