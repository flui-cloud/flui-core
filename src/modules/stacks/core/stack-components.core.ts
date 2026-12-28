import { installIdOf } from '../../applications/services/application-grouping.core';

/** Lowercase words joined by dashes: it becomes part of a copy's own names. */
export const COMPONENT_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
export const COMPONENT_NAME_MAX = 40;

const COMPOSED_PART_LABEL = 'flui.cloud/composed-component';

export interface MemberApp {
  id: string;
  name: string;
  slug: string;
  metadata?: Record<string, string> | null;
  labels?: Record<string, string> | null;
  componentName?: string | null;
}

export interface MemberInstall {
  id: string;
  displayName: string;
  componentName?: string | null;
}

/** One component: an application on its own, or a whole install. */
export interface ComponentUnit<
  A extends MemberApp = MemberApp,
  I extends MemberInstall = MemberInstall,
> {
  install: I | null;
  apps: A[];
}

export interface NamedComponent<
  A extends MemberApp = MemberApp,
  I extends MemberInstall = MemberInstall,
> extends ComponentUnit<A, I> {
  name: string;
  appNames: Map<string, string>;
}

/** Applications of one live install are one component; any other stands alone. */
export function unitsOf<A extends MemberApp, I extends MemberInstall>(
  apps: A[],
  installs: Map<string, I>,
): ComponentUnit<A, I>[] {
  const units = new Map<string, ComponentUnit<A, I>>();
  for (const app of apps) {
    const install = installs.get(installIdOf(app) ?? '') ?? null;
    const key = install ? `install:${install.id}` : `app:${app.id}`;
    const unit = units.get(key);
    if (unit) unit.apps.push(app);
    else units.set(key, { install, apps: [app] });
  }
  return [...units.values()];
}

export function toComponentName(text: string): string {
  const name = text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, COMPONENT_NAME_MAX)
    .replace(/^-|-$/g, '');
  return name || 'component';
}

function numbered(name: string, taken: (candidate: string) => boolean): string {
  if (!taken(name)) return name;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate =
      name.slice(0, COMPONENT_NAME_MAX - suffix.length).replace(/-$/, '') +
      suffix;
    if (!taken(candidate)) return candidate;
  }
}

function appNamesOf(unit: ComponentUnit, name: string): Map<string, string> {
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const app of unit.apps) {
    const part = unit.install && app.labels?.[COMPOSED_PART_LABEL];
    let own = part ? `${name}-${toComponentName(part)}` : name;
    if (used.has(own)) own = `${name}-${toComponentName(app.slug)}`;
    used.add(own);
    names.set(app.id, own);
  }
  return names;
}

/**
 * Gives every component its name. A name asked for is used as it is; the ones
 * Flui makes up step aside for it and for each other. Returns the first name
 * asked for twice instead of a list when there is one.
 */
export function nameComponents<A extends MemberApp, I extends MemberInstall>(
  units: ComponentUnit<A, I>[],
  asked: (unit: ComponentUnit<A, I>) => string | null | undefined,
  reserved: Iterable<string> = [],
): { components: NamedComponent<A, I>[]; clash: string | null } {
  const taken = new Set(reserved);
  const named = new Map<ComponentUnit<A, I>, NamedComponent<A, I>>();
  const claim = (unit: ComponentUnit<A, I>, name: string): string | null => {
    const appNames = appNamesOf(unit, name);
    const all = [...new Set([name, ...appNames.values()])];
    const clash = all.find((n) => taken.has(n));
    if (clash) return clash;
    for (const n of all) taken.add(n);
    named.set(unit, { ...unit, name, appNames });
    return null;
  };

  for (const unit of units) {
    const name = asked(unit);
    if (!name) continue;
    const clash = claim(unit, name);
    if (clash) return { components: [], clash };
  }
  for (const unit of units) {
    if (named.has(unit)) continue;
    const base = toComponentName(
      unit.install?.displayName ?? unit.apps[0].name,
    );
    claim(
      unit,
      numbered(base, (candidate) =>
        [candidate, ...appNamesOf(unit, candidate).values()].some((n) =>
          taken.has(n),
        ),
      ),
    );
  }
  return { components: units.map((unit) => named.get(unit)!), clash: null };
}
