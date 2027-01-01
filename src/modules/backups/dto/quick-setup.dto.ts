import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';
import {
  IsStorageKind,
  STORAGE_KIND_WORDS,
} from '../../storage/utils/storage-kinds';

// MVP: only the 'single' profile is supported. 'mirrored' will be reintroduced
// once writing to two destinations at once is GA.
export type QuickSetupProfile = 'single';

export class QuickSetupDto {
  @ApiProperty({ enum: ['single'] })
  @IsString()
  @IsIn(['single'])
  profile: QuickSetupProfile;

  /**
   * One schedule for every policy. Omitted, each kind of backup keeps its own
   * default, spread across the night.
   */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  cronSchedule?: string | null;

  @ApiPropertyOptional({ default: 30 })
  @IsOptional()
  @IsInt()
  @Min(1)
  retentionDays?: number;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  runFirstBackup?: boolean;

  /**
   * Where backups go. Omit to take the first connected candidate that is not
   * on the cluster's own cloud. A destination on that cloud is refused however
   * it is asked for.
   */
  @ApiPropertyOptional({ type: String, description: STORAGE_KIND_WORDS })
  @IsOptional()
  @IsStorageKind()
  primaryProvider?: StorageBackendProvider;
}

export class SetupOptionsResponse {
  @ApiProperty()
  currentProvider: string;

  @ApiProperty()
  primary: {
    provider: StorageBackendProvider;
    ready: boolean;
    needsConnection: boolean;
    reason?: string;
    message?: string;
    warning?: string;
  };

  /** Every destination this cluster may use, so a client can offer a choice. */
  @ApiProperty()
  eligible: Array<{
    provider: StorageBackendProvider;
    ready: boolean;
    needsConnection: boolean;
    reason?: string;
    message?: string;
    warning?: string;
  }>;

  @ApiProperty()
  recommendedReplicas: Array<{
    provider: StorageBackendProvider;
    ready: boolean;
    needsConnection: boolean;
    reason?: string;
    message?: string;
  }>;

  @ApiProperty()
  estimate: {
    currency: 'EUR';
    clusterMonthlyCents: number | null;
    clusterUnavailableReason?: string;
    clusterVat?: { included: boolean; ratePercent: string | null };
    backupMonthlyCentsBy: {
      single: number | null;
      mirrored: number | null;
    };
    backupUnavailableReason?: string;
    /** The price the backup estimate used, and where it comes from. */
    backupPricingSource?: string;
    estimatedDataGb: number | null;
    estimatedDataSource?: 'last-backup' | 'pvc-requests';
    backupScope: {
      k8sResources: boolean;
      /**
       * `per-application`: every application's own policy, with the engine that
       * fits it. The older values described the cluster-wide engine.
       */
      persistentVolumes: 'per-application' | 'shared-storage-only' | false;
      method: string;
      notes: string;
    };
    disclaimer: string;
  };
}
