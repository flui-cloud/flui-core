import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { type SnapshotRows } from './snapshot-shape.core';
import { objectNames } from './copy-objects.core';
import { NamedApp, SourceNames } from './source-names.core';

/** The host of an address written with or without its scheme; null when it cannot be read. */
export function hostOf(address: string): string | null {
  const written = address.trim();
  try {
    const url = new URL(
      written.includes('://') ? written : `http://${written}`,
    );
    return url.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** The names by which the source and what it shares can be written somewhere. */
export function namesOfRows(
  rows: SnapshotRows,
  labelOf: (app: ApplicationEntity) => string,
): SourceNames {
  const named = (app: ApplicationEntity): NamedApp => ({
    id: app.id,
    label: labelOf(app),
    name: app.name,
    slug: app.slug,
    namespace: app.k8sNamespace,
    objects: objectNames(
      { ...app, pooled: !!app.pooler },
      rows.jobs
        .filter((j) => j.applicationId === app.id)
        .map((j) => j.resourceName),
    ).map((o) => o.name),
  });
  const hosts = new Map<string, SourceNames['hosts'][number]>();
  const addHost = (host: string | null | undefined, app: ApplicationEntity) => {
    const lower = host?.toLowerCase();
    if (lower && !hosts.has(lower)) {
      hosts.set(lower, { host: lower, app: app.id, label: labelOf(app) });
    }
  };
  for (const app of rows.apps) {
    const own = rows.endpoints.filter((e) => e.applicationId === app.id);
    for (const e of own) {
      addHost(e.fqdn, app);
      addHost(e.syncedDomain, app);
    }
  }
  for (const install of rows.installs) {
    const app = rows.apps.find((a) => installIdOf(a) === install.id);
    if (!app) continue;
    addHost(install.resolvedFqdn, app);
    addHost(install.requestedDomain, app);
  }
  return {
    apps: rows.apps.map(named),
    installs: rows.installs.map((i) => ({
      id: i.id,
      label: i.componentName ?? i.displayName,
      slug: i.slug,
    })),
    hosts: [...hosts.values()],
    shared: rows.stack.sharedDependencies.flatMap((d) => {
      const app = rows.sharedApps.find((a) => a.id === d.applicationId);
      return app
        ? [{ ...named(app), label: d.name, objects: [], dependency: d.name }]
        : [];
    }),
    sharedHosts: rows.stack.sharedDependencies.flatMap((d) => {
      const host = d.address && hostOf(d.address);
      return host ? [{ host, dependency: d.name }] : [];
    }),
  };
}
