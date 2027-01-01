import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { ClusterNodeEntity } from '../../infrastructure/clusters/entities/cluster-node.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { money } from '../../infrastructure/clusters/costs/provider-billing';
import { ClusterBillingResponseDto } from '../../infrastructure/clusters/dto/cluster-billing.dto';
import { ClusterBillingService } from '../../infrastructure/clusters/services/cluster-billing.service';
import { BackupDestinationRepository } from '../repositories/backup-destination.repository';
import { BackupArtifactRepository } from '../repositories/backup-artifact.repository';
import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';
import {
  listPriceFor,
  moduleStorageCost,
} from '../utils/storage-list-price.util';

interface ProviderPricing {
  baseCentsPerMonth: number;
  includedGb: number;
  marginalCentsPerGb: number;
}

/**
 * Politica costi: o si recupera da fonte affidabile (provider API o user
 * override esplicito), o si ritorna `null`. NESSUN valore di default
 * inventato — il FE mostrerà "Costi non disponibili" quando non c'è dato.
 */

export type EstimateProfile = 'single' | 'mirrored';

const DISCLAIMER =
  "Estimated costs. They vary with actual usage, commercial discounts and changes to the provider's price list.";

const NOT_AVAILABLE_REASON_DESTINATION_NO_COST =
  'No cost-per-GB set on this BackupDestination and no provider pricing API integrated. Set costPerGbMonthCents on the destination to enable estimates.';

export interface NodeCostBreakdown {
  nodeId: string;
  type: string;
  cents: number | null;
  unavailableReason?: string;
}

export interface ClusterCostEstimate {
  clusterMonthlyCents: number | null;
  unavailableReason?: string;
  nodeBreakdown: NodeCostBreakdown[];
  currency: 'EUR';
  disclaimer: string;
  /** The same estimate in the currency the provider publishes. */
  providerEstimate?: { monthlyCents: number; currency: string };
  /** Whether the figures above carry VAT: not every provider publishes it. */
  vat?: { included: boolean; ratePercent: string | null };
}

export interface DestinationCostBreakdown {
  provider: StorageBackendProvider | string;
  centsPerMonth: number | null;
  unavailableReason?: string;
  /** Where the price came from, in words, so the figure can be judged. */
  pricingSource?: string;
}

export interface BackupEstimateResult {
  estimatedDataGb: number | null;
  estimatedDataReason?: string;
  estimatedDataSource?: 'last-backup' | 'pvc-requests';
  primary: DestinationCostBreakdown;
  replica?: DestinationCostBreakdown;
  totalCentsPerMonth: number | null; // null se almeno una componente non disponibile
  unavailableReason?: string;
  currency: 'EUR';
  disclaimer: string;
}

@Injectable()
export class BillingEstimatorService {
  private readonly logger = new Logger(BillingEstimatorService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepo: Repository<ClusterEntity>,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodeRepo: Repository<ClusterNodeEntity>,
    private readonly encryption: EncryptionService,
    private readonly k8s: KubernetesService,
    private readonly clusterBilling: ClusterBillingService,
    private readonly destRepo: BackupDestinationRepository,
    private readonly artifactRepo: BackupArtifactRepository,
    private readonly config: ConfigService,
  ) {}

  private providerPricingFromEnv(
    provider: StorageBackendProvider,
  ): ProviderPricing | null {
    const prefixMap: Partial<Record<StorageBackendProvider, string>> = {
      [StorageBackendProvider.SCALEWAY_OBJECT_STORAGE]:
        'FLUI_BACKUP_PRICE_SCALEWAY_OS',
      [StorageBackendProvider.OVH_OBJECT_STORAGE]: 'FLUI_BACKUP_PRICE_OVH_OS',
    };
    const prefix = prefixMap[provider];
    if (!prefix) return null;
    const base = this.config.get<string>(`${prefix}_BASE_CENTS_PER_MONTH`);
    const included = this.config.get<string>(`${prefix}_INCLUDED_GB`);
    const marginal = this.config.get<string>(`${prefix}_MARGINAL_CENTS_PER_GB`);
    if (base == null || included == null || marginal == null) return null;
    const b = Number(base);
    const i = Number(included);
    const m = Number(marginal);
    if (!Number.isFinite(b) || !Number.isFinite(i) || !Number.isFinite(m)) {
      return null;
    }
    return {
      baseCentsPerMonth: b,
      includedGb: i,
      marginalCentsPerGb: m,
    };
  }

  async estimateClusterMonthlyCost(
    clusterId: string,
  ): Promise<ClusterCostEstimate> {
    const cluster = await this.clusterRepo.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      return {
        clusterMonthlyCents: null,
        unavailableReason: 'Cluster not found',
        nodeBreakdown: [],
        currency: 'EUR',
        disclaimer: DISCLAIMER,
      };
    }
    try {
      const billing = await this.clusterBilling.getClusterBilling(clusterId);
      return await this.fromRunRate(billing);
    } catch (err: any) {
      this.logger.warn(
        `Unable to compute the cost of cluster ${clusterId}: ${err?.message ?? err}`,
      );
      return this.unknownClusterCost(
        'The price of this cluster could not be read. Try again later.',
      );
    }
  }

  private async fromRunRate(
    billing: ClusterBillingResponseDto,
  ): Promise<ClusterCostEstimate> {
    const { runRate, currency } = billing;
    if (!billing.priced) {
      const reason = `Flui has no price list for ${billing.provider}, so the cost of this cluster is unknown.`;
      const nodes = await this.nodeRepo.find({
        where: { clusterId: billing.clusterId },
      });
      return this.unknownClusterCost(
        reason,
        nodes.map((n) => ({
          nodeId: n.id,
          type: (n.metadata?.serverType as string) ?? 'unknown',
          cents: null,
          unavailableReason: reason,
        })),
      );
    }

    const inEuros = currency === 'EUR';
    const breakdown: NodeCostBreakdown[] = (runRate.nodes ?? []).map((n) => {
      const cents = this.toCents(n.monthlyGross);
      return {
        nodeId: n.nodeId,
        type: n.serverType,
        cents: inEuros ? cents : null,
        ...(cents === null
          ? { unavailableReason: 'This server has no known price.' }
          : {}),
      };
    });

    const total = this.toCents(runRate.monthlyGross);
    let reason: string | undefined;
    if (runRate.unpricedItems) {
      reason =
        'Some running servers or volumes have no known price, so the total is unknown.';
    } else if (runRate.activeNodes === 0 || total === null) {
      reason =
        'No running server is recorded for this cluster, so its monthly price is unknown.';
    } else if (!inEuros) {
      reason = `About ${money(runRate.monthlyGross, currency, 2)} a month at list prices. Flui does not convert ${currency} to EUR.`;
    }
    return {
      clusterMonthlyCents: reason ? null : total,
      unavailableReason: reason,
      nodeBreakdown: breakdown,
      currency: 'EUR',
      disclaimer: DISCLAIMER,
      vat: billing.vat,
      ...(total !== null && !runRate.unpricedItems && runRate.activeNodes > 0
        ? { providerEstimate: { monthlyCents: total, currency } }
        : {}),
    };
  }

  private unknownClusterCost(
    unavailableReason: string,
    nodeBreakdown: NodeCostBreakdown[] = [],
  ): ClusterCostEstimate {
    return {
      clusterMonthlyCents: null,
      unavailableReason,
      nodeBreakdown,
      currency: 'EUR',
      disclaimer: DISCLAIMER,
    };
  }

  async estimateBackupMonthlyCost(
    clusterId: string,
    profile: EstimateProfile,
    primaryProvider: StorageBackendProvider,
    replicaProvider?: StorageBackendProvider,
    primaryDestinationId?: string,
    replicaDestinationId?: string,
    primaryRegion?: string,
  ): Promise<BackupEstimateResult> {
    const sizeEstimate = await this.estimateBackupDataGb(clusterId);
    const dataGb = sizeEstimate.gb;
    const sizeReason = sizeEstimate.reason;
    const sizeSource = sizeEstimate.source as
      | 'last-backup'
      | 'pvc-requests'
      | undefined;

    const primary = await this.computeDestinationCost(
      dataGb,
      primaryProvider,
      primaryDestinationId,
      primaryRegion,
    );
    const replica =
      profile === 'mirrored' && replicaProvider
        ? await this.computeDestinationCost(
            dataGb,
            replicaProvider,
            replicaDestinationId,
          )
        : undefined;

    const anyUnavailable =
      dataGb === null ||
      primary.centsPerMonth === null ||
      replica?.centsPerMonth === null;

    const total = anyUnavailable
      ? null
      : (primary.centsPerMonth ?? 0) + (replica?.centsPerMonth ?? 0);

    let unavailableReason: string | undefined;
    if (anyUnavailable) {
      unavailableReason =
        dataGb === null
          ? (sizeReason ?? 'Backup data size not detectable')
          : (primary.unavailableReason ??
            replica?.unavailableReason ??
            NOT_AVAILABLE_REASON_DESTINATION_NO_COST);
    }

    return {
      estimatedDataGb: dataGb,
      estimatedDataReason: sizeReason,
      estimatedDataSource: sizeSource,
      primary,
      replica,
      totalCentsPerMonth: total,
      unavailableReason,
      currency: 'EUR',
      disclaimer: DISCLAIMER,
    };
  }

  private async computeDestinationCost(
    dataGb: number | null,
    provider: StorageBackendProvider,
    destinationId?: string,
    intendedRegion?: string,
  ): Promise<DestinationCostBreakdown> {
    if (dataGb === null) {
      return {
        provider,
        centsPerMonth: null,
        unavailableReason: 'Data size not detectable — cannot compute cost',
      };
    }
    // 1. Override esplicito sulla BackupDestination (user-set)
    let region = intendedRegion;
    if (destinationId) {
      const dest = await this.destRepo.findById(destinationId);
      region = dest?.region;
      if (dest?.costPerGbMonthCents != null) {
        const listed = listPriceFor(provider);
        return {
          provider,
          centsPerMonth: Math.round(dataGb * dest.costPerGbMonthCents),
          pricingSource:
            dest.metadata?.costSource === 'list-price' && listed
              ? listed.source
              : 'Price set on this destination',
        };
      }
    }
    // 2. Listino provider da env (pricing pubblico, vedere .env.example)
    const pricing = this.providerPricingFromEnv(provider);
    if (pricing) {
      const billable = Math.max(0, dataGb - pricing.includedGb);
      const cents =
        pricing.baseCentsPerMonth + billable * pricing.marginalCentsPerGb;
      return {
        provider,
        centsPerMonth: Math.round(cents),
        pricingSource: 'Price configured on this Flui installation',
      };
    }
    const listed = listPriceFor(provider);
    if (listed) {
      return {
        provider,
        centsPerMonth: Math.round(dataGb * listed.centsPerGbMonth),
        pricingSource: listed.source,
      };
    }
    return {
      provider,
      ...(moduleStorageCost(provider, dataGb, region) ?? {
        centsPerMonth: null,
        unavailableReason: NOT_AVAILABLE_REASON_DESTINATION_NO_COST,
      }),
    };
  }

  /**
   * Stima dimensione backup mensile.
   *
   * Strategia (in ordine di preferenza):
   *  1. Ultimo BackupArtifact con sizeBytes valorizzato per il cluster →
   *     dato reale post-backup, è la fonte più accurata.
   *  2. Fallback: sum(PVC.spec.resources.requests.storage) × 1.2 — upper
   *     bound prima del primo backup (usato per il pre-flight estimate).
   *
   * Casi null:
   *  - Cluster non READY e nessun backup precedente → null
   *  - Kubeconfig mancante e nessun backup → null
   *  - Errore lista PVC → null
   */
  private async estimateBackupDataGb(
    clusterId: string,
  ): Promise<{ gb: number | null; reason?: string; source?: string }> {
    const lastArtifact =
      await this.artifactRepo.findLatestWithSizeForCluster(clusterId);
    if (lastArtifact?.sizeBytes) {
      const bytes = Number(lastArtifact.sizeBytes);
      if (Number.isFinite(bytes) && bytes >= 0) {
        return {
          gb: Math.max(0, Math.round(bytes / 1_000_000_000)),
          source: 'last-backup',
        };
      }
    }

    const cluster = await this.clusterRepo.findOne({
      where: { id: clusterId },
    });
    if (!cluster?.kubeconfigEncrypted) {
      return {
        gb: null,
        reason: 'Cluster kubeconfig not available — cannot inspect PVCs',
      };
    }
    if (cluster.status !== ClusterStatus.READY) {
      return {
        gb: null,
        reason: `Cluster not READY (status=${cluster.status}) — cannot inspect PVCs`,
      };
    }

    try {
      const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
      const pvcs = await this.k8s.listResources(
        kubeconfig,
        'PersistentVolumeClaim',
      );
      const totalGb = (pvcs ?? []).reduce((acc: number, pvc: any) => {
        const req = pvc?.spec?.resources?.requests?.storage ?? '0';
        return acc + this.parseStorageToGb(String(req));
      }, 0);
      return { gb: Math.round(totalGb * 1.2), source: 'pvc-requests' };
    } catch (err: any) {
      this.logger.warn(
        `Failed to estimate PVC size for cluster ${clusterId}: ${err?.message}`,
      );
      return {
        gb: null,
        reason: `Failed to list PVCs: ${err?.message ?? 'unknown error'}`,
      };
    }
  }

  private parseStorageToGb(input: string): number {
    const m = /^(\d+(?:\.\d+)?)([KMGTP]i?)?$/.exec(input);
    if (!m) return 0;
    const value = Number.parseFloat(m[1]);
    const unit = m[2] ?? '';
    const map: Record<string, number> = {
      '': 1 / (1024 * 1024 * 1024),
      Ki: 1 / (1024 * 1024),
      Mi: 1 / 1024,
      Gi: 1,
      Ti: 1024,
      Pi: 1024 * 1024,
      K: (1024 * 1024 * 1024) / (1000 * 1000 * 1000),
      M: (1024 * 1024) / (1000 * 1000),
      G: 1024 / 1000,
      T: (1024 * 1024) / 1000,
    };
    return value * (map[unit] ?? 1);
  }

  private toCents(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? Math.round(num * 100) : null;
  }
}
