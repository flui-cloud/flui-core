import { AppPlace } from './installation';

export const MODERN_REVISION = '2026-07-28';
export const LEGACY_REVISIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];
export const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
export const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
export const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo';
export const CHECK_HINT = 'Run `flui link --check` for a full diagnosis.';

export type Json = Record<string, unknown>;

export function isRecord(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function messageOf(value: unknown, fallback: string): string {
  return isRecord(value) && typeof value.message === 'string'
    ? value.message
    : fallback;
}

export interface McpTarget {
  apiUrl: string;
  apiKey: string;
  profile: string;
  environment: string | null;
}

export class TargetError extends Error {
  constructor(
    readonly problem: string,
    readonly fix?: string,
  ) {
    super(fix ? `${problem} Fix: ${fix}` : problem);
    this.name = 'TargetError';
  }
}

export interface EnvironmentStatus {
  name: string;
  installation: string;
  app: string;
  isDefault: boolean;
  profile: string | null;
  ready: boolean;
  cluster?: string;
  clusterId?: string;
  appId?: string;
  problem?: string;
  fix?: string;
}

export interface LinkedEnvironments {
  file: string;
  default: string;
  list: EnvironmentStatus[];
}

export interface ProxySource {
  environments(): LinkedEnvironments | null;
  unlinked(): { profile: string; apiUrl: string | null };
  target(environment: string | null): Promise<McpTarget>;
  locate(environment: string): Promise<AppPlace>;
}
