import type {
  SandboxSpaceDto,
  SandboxSpaceQuotaDto,
  SandboxSpaceEstimateDto,
  SandboxSpaceVulnerabilitiesDto,
} from '../dto/sandbox-space.dto';
import type { TrialRoom } from '../constants/sandbox-install-fit';

/**
 * The guest's own space, read from the cluster. A token rather than the class,
 * so the fence and the projections that ask for it do not load the cluster
 * client to be built.
 */
export const SANDBOX_SPACE = Symbol('SandboxSpace');

export interface SandboxSpaceReader {
  view(userId: string): Promise<SandboxSpaceDto>;
  quotaFor(userId: string): Promise<SandboxSpaceQuotaDto>;
  /** Every key of the space's quota and the largest volume it allows, for an install about to start. */
  roomFor(userId: string): Promise<TrialRoom>;
  vulnerabilities(userId: string): Promise<SandboxSpaceVulnerabilitiesDto>;
  estimate(userId: string): Promise<SandboxSpaceEstimateDto>;
}
