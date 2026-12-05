import type {
  SandboxSpaceDto,
  SandboxSpaceQuotaDto,
} from '../dto/sandbox-space.dto';

/**
 * The guest's own space, read from the cluster. A token rather than the class,
 * so the fence and the projections that ask for it do not load the cluster
 * client to be built.
 */
export const SANDBOX_SPACE = Symbol('SandboxSpace');

export interface SandboxSpaceReader {
  view(userId: string): Promise<SandboxSpaceDto>;
  quotaFor(userId: string): Promise<SandboxSpaceQuotaDto>;
}
