import { ApiClient, ApiError } from './api-client';
import { ConfigStorage } from './config-storage';
import {
  BackupDestination,
  CreateBackupDestinationInput,
  BackupPolicy,
  BackupArtifact,
  CreatePolicyInput,
  BackupJob,
  RestoreJob,
  QuickSetupOptions,
  QuickSetupInput,
  PlatformBackupLinks,
  BackupPolicyActivity,
  ClusterProtection,
  ProtectClusterInput,
  BeforeDeployOption,
  BackupDecisionView,
  VeleroFootprint,
  HeartbeatStatus,
} from './backup-client.types';
import type {
  DestinationReleasePlan,
  DestinationReleaseResult,
} from '../../../src/modules/backups/utils/destination-release.util';
import type {
  DestinationForgetPlan,
  DestinationForgetResult,
} from '../../../src/modules/backups/utils/destination-forget.util';
import type { KeptDestination } from '../../../src/modules/backups/utils/kept-destination.util';
import type { ReadinessCondition } from '../../../src/modules/backups/utils/platform-readiness.util';
import type { SealedStorageAccess } from '../../../src/modules/backups/utils/storage-access.util';
import type { PlatformRebuildView } from '../../../src/modules/backups/utils/platform-rebuild.util';

export interface PlatformReadiness {
  ready: boolean;
  checkedAt: string;
  conditions: ReadinessCondition[];
}

export * from './backup-client.types';
export type {
  DestinationForgetPlan,
  DestinationForgetResult,
  DestinationReleasePlan,
  DestinationReleaseResult,
  KeptDestination,
};

export class BackupClient {
  private readonly api: ApiClient;

  constructor(api: ApiClient) {
    this.api = api;
  }

  static fromConfig(profile?: string): BackupClient {
    const cfg = new ConfigStorage(profile);
    const apiUrl = cfg.getApiUrlOrThrow();
    const apiKey = cfg.getApiKeyOrThrow();
    return new BackupClient(new ApiClient({ baseUrl: apiUrl, apiKey }));
  }

  // ─── Quick setup ─────────────────────────────────────────────────────────

  /**
   * What one-click setup would do on this cluster, and whether it can.
   *
   * `ready: false` with a reason rather than an error: "Scaleway is not
   * connected yet" is a thing to go and fix, not a failure of the question.
   */
  async getSetupOptions(clusterId: string): Promise<QuickSetupOptions> {
    return this.api.get(`/clusters/${clusterId}/backups/setup-options`);
  }

  async startQuickSetup(
    clusterId: string,
    input: QuickSetupInput,
  ): Promise<{ operationId?: string; policyId?: string }> {
    return this.api.post(`/clusters/${clusterId}/backups/quick-setup`, input);
  }

  // ─── Cluster protection ──────────────────────────────────────────────────

  async protectCluster(
    clusterId: string,
    input: ProtectClusterInput,
  ): Promise<{ operationId: string; protection: ClusterProtection }> {
    return this.api.post(`/clusters/${clusterId}/backups/protection`, input);
  }

  async getClusterProtection(clusterId: string): Promise<ClusterProtection> {
    return this.api.get(`/clusters/${clusterId}/backups/protection`);
  }

  async stopClusterProtection(
    clusterId: string,
  ): Promise<{ stopped: boolean }> {
    return this.api.delete(`/clusters/${clusterId}/backups/protection`);
  }

  async setBeforeDeploy(
    applicationId: string,
    input: { enabled: boolean; required?: boolean },
  ): Promise<BeforeDeployOption> {
    return this.api.put(
      `/applications/${applicationId}/backup-before-deploy`,
      input,
    );
  }

  async setBackupDecision(
    applicationId: string,
    input: { notBackedUp: boolean; note?: string },
  ): Promise<BackupDecisionView> {
    return this.api.put(
      `/applications/${applicationId}/backup-decision`,
      input,
    );
  }

  // ─── Destinations ────────────────────────────────────────────────────────

  async listDestinations(): Promise<BackupDestination[]> {
    return this.api.get('/backup-destinations');
  }

  async getDestination(id: string): Promise<BackupDestination> {
    return this.api.get(`/backup-destinations/${id}`);
  }

  async createDestination(
    input: CreateBackupDestinationInput,
  ): Promise<BackupDestination> {
    return this.api.post('/backup-destinations', input);
  }

  async testDestination(
    id: string,
  ): Promise<{ healthy: boolean; error?: string }> {
    return this.api.post(`/backup-destinations/${id}/test`);
  }

  async setDestinationCost(
    id: string,
    costPerGbMonthCents: number | null,
  ): Promise<BackupDestination> {
    return this.api.patch(`/backup-destinations/${id}/cost`, {
      costPerGbMonthCents,
    });
  }

  async refreshDestinationUsage(id: string): Promise<{ ok: boolean }> {
    return this.api.post(`/backup-destinations/${id}/refresh-usage`);
  }

  async deleteDestination(id: string): Promise<{ ok: boolean }> {
    return this.api.delete(`/backup-destinations/${id}`);
  }

  /** What deleting the destination with its data would remove. Read-only. */
  async getDestinationReleasePlan(id: string): Promise<DestinationReleasePlan> {
    return this.api.get(`/backup-destinations/${id}/with-data/plan`, {
      timeoutMs: 5 * 60_000,
    });
  }

  async deleteDestinationWithData(
    id: string,
  ): Promise<DestinationReleaseResult> {
    return this.api.delete(`/backup-destinations/${id}/with-data`, {
      timeout: 30 * 60_000,
    });
  }

  /** What Flui would forget with the destination. It reads nothing from the storage. */
  async getDestinationForgetPlan(id: string): Promise<DestinationForgetPlan> {
    return this.api.get(`/backup-destinations/${id}/forget/plan`);
  }

  async forgetDestination(
    id: string,
    forGood = false,
  ): Promise<DestinationForgetResult> {
    return this.api.delete(
      `/backup-destinations/${id}/forget${forGood ? '?forGood=true' : ''}`,
    );
  }

  /** Storages removed from Flui whose backups come back with them. */
  async listKeptDestinations(): Promise<KeptDestination[]> {
    return this.api.get('/backup-destinations/kept');
  }

  async deleteKeptDestination(id: string): Promise<void> {
    await this.api.delete(`/backup-destinations/kept/${id}`);
  }

  // ─── Policies ────────────────────────────────────────────────────────────

  async listPolicies(): Promise<BackupPolicy[]> {
    return this.api.get('/backup-policies');
  }

  async listPoliciesForCluster(clusterId: string): Promise<BackupPolicy[]> {
    return this.api.get(`/backup-policies/cluster/${clusterId}`);
  }

  async getPolicy(id: string): Promise<BackupPolicy> {
    return this.api.get(`/backup-policies/${id}`);
  }

  async getPolicyActivity(
    id: string,
    limit?: number,
  ): Promise<BackupPolicyActivity> {
    const query = limit ? `?limit=${limit}` : '';
    return this.api.get(
      `/backup-policies/${encodeURIComponent(id)}/activity${query}`,
    );
  }

  async listPolicyActivity(): Promise<BackupPolicyActivity[]> {
    return this.api.get('/backup-policies/activity');
  }

  async platformReadiness(): Promise<PlatformReadiness> {
    return this.api.get('/backups/platform/readiness');
  }

  /** Null from an older installation, or one without a platform backup. */
  async platformStorageAccess(): Promise<SealedStorageAccess | null> {
    return this.api
      .get<SealedStorageAccess>('/backups/platform/storage-access')
      .catch((error: ApiError) => {
        if (error.statusCode === 404) return null;
        throw error;
      });
  }

  async platformRebuild(): Promise<PlatformRebuildView | null> {
    const { rebuild } = await this.api.get<{
      rebuild: PlatformRebuildView | null;
    }>('/backups/platform/rebuild', { timeoutMs: 10_000 });
    return rebuild;
  }

  async reportRebuildStep(
    operationId: string,
    step: string,
    error?: string,
  ): Promise<PlatformRebuildView> {
    return this.api.post(
      `/backups/platform/rebuild/${encodeURIComponent(operationId)}/steps/${encodeURIComponent(step)}`,
      error ? { error } : {},
      { timeoutMs: 10_000 },
    );
  }

  async heartbeat(): Promise<HeartbeatStatus> {
    return this.api.get('/backup-policies/heartbeat');
  }

  /** Every backup recorded for one application or one cluster. */
  async listArtifacts(filter: {
    applicationId?: string;
    clusterId?: string;
  }): Promise<BackupArtifact[]> {
    const params = new URLSearchParams();
    if (filter.applicationId) params.set('applicationId', filter.applicationId);
    if (filter.clusterId) params.set('clusterId', filter.clusterId);
    return this.api.get(`/backup-artifacts?${params.toString()}`);
  }

  /** Only the last backup of a temporary instance. */
  async deleteArtifact(
    id: string,
  ): Promise<{ deleted: boolean; reason: string | null }> {
    return this.api.delete(`/backup-artifacts/${encodeURIComponent(id)}`, {
      timeout: 5 * 60_000,
    });
  }

  async createPolicy(input: CreatePolicyInput): Promise<BackupPolicy> {
    return this.api.post('/backup-policies', input);
  }

  /**
   * Its own endpoint because the order differs: pgBackRest is configured and
   * proven before the policy row is written, so a failure is the answer to
   * this call rather than a failed job hours later.
   */
  async updatePolicyOptions(
    id: string,
    options: {
      pauseDuringCopy?: boolean;
      excludeVolumes?: string[];
      keepMonthly?: boolean;
      sameProviderAck?: boolean;
    },
  ): Promise<BackupPolicy> {
    return this.api.patch(`/backup-policies/${id}/options`, options);
  }

  async enableDatabase(input: CreatePolicyInput): Promise<BackupPolicy> {
    return this.api.post('/backup-policies/enable-database', input);
  }

  async pausePolicy(id: string): Promise<BackupPolicy> {
    return this.api.post(`/backup-policies/${id}/pause`);
  }

  async setPlatformConfig(
    policyId: string,
    cfg: { recipient: string; heartbeatUrl?: string; clearHeartbeat?: boolean },
  ): Promise<BackupPolicy> {
    return this.api.post(`/backup-policies/${policyId}/platform-config`, cfg);
  }

  async resumePolicy(id: string): Promise<BackupPolicy> {
    return this.api.post(`/backup-policies/${id}/resume`);
  }

  async deletePolicy(id: string): Promise<{ ok: boolean }> {
    return this.api.delete(`/backup-policies/${id}`);
  }

  // ─── Jobs ────────────────────────────────────────────────────────────────

  async runJobForPolicy(policyId: string): Promise<BackupJob> {
    return this.api.post('/backup-jobs', { policyId });
  }

  async platformBackupLinks(jobId?: string): Promise<PlatformBackupLinks> {
    const query = jobId ? `?jobId=${encodeURIComponent(jobId)}` : '';
    return this.api.get(`/backup-artifacts/platform/download${query}`);
  }

  async getJob(id: string): Promise<BackupJob> {
    return this.api.get(`/backup-jobs/${id}`);
  }

  async listJobsForCluster(clusterId: string): Promise<BackupJob[]> {
    return this.api.get(`/backup-jobs/cluster/${clusterId}`);
  }

  // ─── Restore ─────────────────────────────────────────────────────────────

  async previewRestore(input: {
    artifactId: string;
    sourceDestinationId: string;
  }): Promise<Record<string, any>> {
    return this.api.post('/restore-jobs/preview', input);
  }

  async listRestores(): Promise<RestoreJob[]> {
    return this.api.get('/restore-jobs');
  }

  async getRestore(id: string): Promise<RestoreJob> {
    return this.api.get(`/restore-jobs/${id}`);
  }

  // ─── Retired cluster-backup engine ───────────────────────────────────────

  async getVeleroFootprint(clusterId: string): Promise<VeleroFootprint> {
    return this.api.get(`/clusters/${clusterId}/backups/velero`);
  }

  async uninstallVelero(
    clusterId: string,
  ): Promise<{ operationId: string; alreadyRunning: boolean }> {
    return this.api.post(`/clusters/${clusterId}/backups/velero/uninstall`, {});
  }
}
