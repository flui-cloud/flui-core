import { ApiClient } from './api-client';
import { ConfigStorage } from './config-storage';

export interface SandboxTenancy {
  id: string;
  state: string;
  namespace: string;
  clusterId: string;
  claimedAt?: string | null;
  expiresAt?: string | null;
  asleepSince?: string | null;
  reapedAt?: string | null;
  reapAttempts: number;
  lastError?: string | null;
  createdAt: string;
}

export type SignInProvider = 'github' | 'google';

export interface SignInProviderStatus {
  provider: SignInProvider;
  name: string;
  connected: boolean;
  source: 'flui' | 'environment' | 'identity-provider' | null;
  clientId: string | null;
  connectedAt: string | null;
  connectedBy: string | null;
  disconnectedAt: string | null;
  onSignInPage: boolean;
}

export interface SignInProviders {
  demo: boolean;
  callbackUrl: string | null;
  intentCallbackUrl?: string | null;
  providers: SignInProviderStatus[];
}

export interface VisitorStats {
  entranceOpen: boolean;
  visitorsNow: number;
  poolReady: number;
  poolMin: number;
  upgraded: number;
  merged: number;
  last24h: {
    created: number;
    refused: number;
    refusedByReason: Array<{ reason: string; count: number }>;
  };
}

export interface TrialView {
  state: 'waitlisted' | 'invited' | 'waiting' | 'active' | 'ended';
  cohort: 'standard' | 'early';
  days: number;
  startedAt: string | null;
  endsAt: string | null;
  daysLeft: number;
  graceEndsAt: string | null;
  invitationEndsAt?: string | null;
  suspendedAt?: string | null;
  suspendedReason?: string | null;
}

export interface SandboxTrial extends TrialView {
  id: string;
  email: string | null;
  userId: string | null;
  endedAt: string | null;
  invitedAt: string | null;
  note: string | null;
  remindersSent: number[];
  closedAt?: string | null;
  endNotice: 'sent' | 'pending' | 'unreachable' | null;
  lastSeenAt: string | null;
  area: string | null;
  areaExpiresAt: string | null;
  changes: number;
}

export interface SandboxSession {
  hasArea: boolean;
  visitor: boolean;
  asleepSince?: string | null;
  trial?: TrialView | null;
}

/**
 * The guest areas of a demo instance, from the operator's side.
 *
 * Removing one used to mean opening the machine and deleting a namespace, which
 * skips the reaper — and the reaper is the only thing that also removes the
 * identity-provider account behind the area.
 */
export interface SandboxSettings {
  enabled: boolean;
  acceptingClaims: boolean;
  acceptingClaimsSource: 'set' | 'environment';
  clusterId: string | null;
  clusterName: string | null;
  clusterStatus?: string | null;
  clusterSource: 'set' | 'environment';
  maxSlots: number;
  maxSlotsSource: 'set' | 'environment';
  slotsInMemory?: number | null;
  claimedAreas: number;
  trialRequestUrl?: string | null;
  trialRequestUrlSource?: 'set' | 'environment';
  trialRequestToken?: boolean;
  trialRequestTokenSource?: 'set' | 'environment';
  updatedAt: string | null;
}

export class SandboxClient {
  private readonly api: ApiClient;

  constructor(api: ApiClient) {
    this.api = api;
  }

  static fromConfig(profile?: string): SandboxClient {
    const cfg = new ConfigStorage(profile);
    const apiUrl = cfg.getApiUrlOrThrow();
    const apiKey = cfg.getApiKeyOrThrow();
    return new SandboxClient(new ApiClient({ baseUrl: apiUrl, apiKey }));
  }

  async settings(): Promise<SandboxSettings> {
    return this.api.get<SandboxSettings>('/sandbox/settings');
  }

  /** Null hands a setting back to the environment. */
  async updateSettings(change: {
    acceptingClaims?: boolean | null;
    maxSlots?: number | null;
    trialRequestUrl?: string | null;
    trialRequestToken?: string | null;
  }): Promise<SandboxSettings> {
    return this.api.patch<SandboxSettings>('/sandbox/settings', change);
  }

  async setCluster(
    clusterId: string | null,
    force = false,
  ): Promise<SandboxSettings> {
    return this.api.put<SandboxSettings>('/sandbox/settings/cluster', {
      clusterId,
      ...(force ? { force: true } : {}),
    });
  }

  /** For a guest: starts what the space's sleep stopped. */
  async wake(): Promise<SandboxSession> {
    return this.api.post<SandboxSession>('/sandbox/wake');
  }

  async listTenancies(): Promise<SandboxTenancy[]> {
    return this.api.get<SandboxTenancy[]>('/sandbox/tenancies');
  }

  /** `ref` is a namespace or an id — whichever the operator has in front of them. */
  async expire(ref: string): Promise<SandboxTenancy> {
    return this.api.post<SandboxTenancy>(
      `/sandbox/tenancies/${encodeURIComponent(ref)}/expire`,
    );
  }

  async listSignInProviders(): Promise<SignInProviders> {
    return this.api.get<SignInProviders>('/sandbox/sign-in/providers');
  }

  /** The secret travels in this one request body, to the identity provider, and nowhere else. */
  async connectSignInProvider(
    provider: SignInProvider,
    credentials: { clientId: string; clientSecret: string },
  ): Promise<SignInProviderStatus> {
    return this.api.put<SignInProviderStatus>(
      `/sandbox/sign-in/providers/${encodeURIComponent(provider)}`,
      credentials,
    );
  }

  async disconnectSignInProvider(
    provider: SignInProvider,
  ): Promise<SignInProviderStatus> {
    return this.api.delete<SignInProviderStatus>(
      `/sandbox/sign-in/providers/${encodeURIComponent(provider)}`,
    );
  }

  async visitorStats(): Promise<VisitorStats> {
    return this.api.get<VisitorStats>('/sandbox/visitors/stats');
  }

  /** Null for anyone who is not a guest of the demo. */
  async session(): Promise<SandboxSession | null> {
    return this.api.get<SandboxSession | null>('/sandbox/session');
  }

  async listTrials(): Promise<SandboxTrial[]> {
    return this.api.get<SandboxTrial[]>('/sandbox/trials');
  }

  async inviteTrial(input: {
    email: string;
    early?: boolean;
    days?: number;
    note?: string;
  }): Promise<{ trial: SandboxTrial; mailed: boolean }> {
    return this.api.post('/sandbox/trials/invitations', input);
  }

  /** `ref` is the address, the trial id or the user id. */
  async extendTrial(
    ref: string,
    change: { days?: number; until?: string; note?: string },
  ): Promise<SandboxTrial> {
    return this.api.post<SandboxTrial>(
      `/sandbox/trials/${encodeURIComponent(ref)}/extend`,
      change,
    );
  }

  async suspendTrial(ref: string, reason: string): Promise<SandboxTrial> {
    return this.api.post<SandboxTrial>(
      `/sandbox/trials/${encodeURIComponent(ref)}/suspend`,
      { reason },
    );
  }

  async resumeTrial(ref: string): Promise<SandboxTrial> {
    return this.api.post<SandboxTrial>(
      `/sandbox/trials/${encodeURIComponent(ref)}/resume`,
      {},
    );
  }

  async endTrial(ref: string, note?: string): Promise<SandboxTrial> {
    return this.api.post<SandboxTrial>(
      `/sandbox/trials/${encodeURIComponent(ref)}/end`,
      note ? { note } : {},
    );
  }
}
