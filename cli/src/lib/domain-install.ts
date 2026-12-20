import {
  DEFAULT_SYSTEM_LABELS,
  hostnameProblem,
  normalizeHostnameInput,
  wildcardLabelProblem,
} from 'src/modules/dns/utils/system-hostnames.util';
import { buildNipBaseDomain } from './nip-base-domain.util';

export type DomainDnsProvider = 'hetzner' | 'scaleway';

export interface SystemHosts {
  base: string;
  api: string;
  web: string;
  auth: string;
}

export interface DomainInstall {
  domain: string;
  dnsProvider: DomainDnsProvider;
  providerZone: string;
  hosts: SystemHosts;
}

export interface DomainNames {
  dashboard?: string;
  api?: string;
  auth?: string;
}

export function normalizeDomain(raw: string): string {
  const domain = normalizeHostnameInput(raw);
  const problem = hostnameProblem(domain);
  if (problem) throw new Error(`--domain ${raw}: ${problem}`);
  return domain;
}

export function domainHosts(
  domain: string,
  names: DomainNames = {},
): SystemHosts {
  const pick = (flag: string, value: string | undefined, fallback: string) => {
    const label = normalizeHostnameInput(value ?? fallback);
    const problem = wildcardLabelProblem(label, domain);
    if (problem) throw new Error(`--${flag}: ${problem}`);
    return label;
  };
  const labels = {
    web: pick(
      'dashboard-name',
      names.dashboard,
      DEFAULT_SYSTEM_LABELS['flui-web'],
    ),
    api: pick('api-name', names.api, DEFAULT_SYSTEM_LABELS['flui-api']),
    auth: pick('auth-name', names.auth, DEFAULT_SYSTEM_LABELS.zitadel),
  };
  if (new Set(Object.values(labels)).size < 3) {
    throw new Error('The dashboard, API and auth names must be different.');
  }
  return {
    base: domain,
    web: `${labels.web}.${domain}`,
    api: `${labels.api}.${domain}`,
    auth: `${labels.auth}.${domain}`,
  };
}

export function recordNames(install: DomainInstall): string[] {
  const { hosts, providerZone } = install;
  return [hosts.web, hosts.api, hosts.auth].map((h) =>
    h.slice(0, h.length - providerZone.length - 1),
  );
}

/** Subdomains of the provider zone to offer when the chosen one is taken. */
export function domainProposals(
  providerZone: string,
  envName?: string,
): string[] {
  const label = normalizeHostnameInput(envName).replaceAll(/[^a-z0-9-]/g, '');
  const candidates = [
    label && !wildcardLabelProblem(label, providerZone) ? label : null,
    'flui',
    ...[2, 3, 4, 5].map((n) => `flui-${n}`),
  ].filter((c): c is string => !!c);
  return [...new Set(candidates)].map((c) => `${c}.${providerZone}`);
}

export function domainInstallOf(metadata: unknown): DomainInstall | null {
  const install = (metadata as { domainInstall?: DomainInstall } | null)
    ?.domainInstall;
  return install?.hosts?.api ? install : null;
}

/** The addresses of a control cluster: its domain when it was installed on one, nip.io otherwise. */
export function systemHostsOf(cluster: {
  masterIpAddress?: string | null;
  nipHostnameToken?: string | null;
  metadata?: unknown;
}): SystemHosts {
  const install = domainInstallOf(cluster.metadata);
  if (install) return install.hosts;
  const base = buildNipBaseDomain(
    cluster.masterIpAddress ?? '',
    cluster.nipHostnameToken,
  );
  const zitadelDomain = (cluster.metadata as { zitadelDomain?: string } | null)
    ?.zitadelDomain;
  return {
    base,
    api: `api.${base}`,
    web: `app.${base}`,
    auth: zitadelDomain || `auth.${base}`,
  };
}

export function domainScriptEnv(
  install?: DomainInstall | null,
): Record<string, string> {
  if (!install) return {};
  return {
    FLUI_BASE_DOMAIN: install.domain,
    FLUI_API_HOST: install.hosts.api,
    FLUI_WEB_HOST: install.hosts.web,
    FLUI_WEB_APEX_HOST: install.hosts.web,
    FLUI_AUTH_HOST: install.hosts.auth,
    FLUI_SYSTEM_TLS_ENABLED: 'true',
  };
}
