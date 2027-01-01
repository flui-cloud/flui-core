import { Injectable, Logger } from '@nestjs/common';
import { CapabilitiesProviderFactory } from '../../../providers/core/factories/capabilities-provider.factory';
import { ProviderFactory } from '../../../providers/core/factories/provider.factory';
import { CloudProvider } from '../../../providers/enums/cloud-provider.enum';
import {
  NodeSizeDto,
  NodeSizePriceDto,
} from '../../../providers/dto/node-size.dto';
import { PricingDto } from '../../../providers/dto/pricing.dto';
import {
  Amount,
  NodeRate,
  PriceBasis,
  VolumeRate,
  ZERO,
  addAmount,
} from '../costs/cost-accrual';
import {
  lacksPrices,
  priceIn,
} from '../../../providers/pricing/server-price.core';
import { KeptAnswers } from '../costs/kept-answers';
import { VatSource, billingOf } from '../costs/provider-billing';
import { ModuleCallError } from '../../../providers/module-host/module-error';

const CACHE_TTL_MS = 15 * 60 * 1000;
const RETRY_MS = 2 * 60 * 1000;
/** How long a page that only shows a price waits for a price list. */
const PAGE_WAIT_MS = 6000;
const VAT_FROM_ACCOUNT: VatSource = 'provider-account';

/** What a lifetime carries in `metadata.price` once priced. */
export interface StampedNodePrice {
  hourlyNet: number;
  hourlyGross: number | null;
  monthlyNet: number | null;
  monthlyGross: number | null;
  /** Missing from the prices recorded before Flui counted disks and addresses. */
  besides?: Amount;
  basis: PriceBasis;
  pricedAt: string;
}

export interface StampedVolumePrice {
  perGbMonthNet: number;
  perGbMonthGross: number | null;
  basis: PriceBasis;
  pricedAt: string;
}

export interface VatInfo {
  /** Whether the gross figures include VAT. False means every amount of this provider is excluding VAT. */
  included: boolean;
  /** The rate the provider applies to this account, when it states one. */
  ratePercent: string | null;
}

function num(value: string | undefined | null): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Null when the disk or the address is charged and nobody can say how much. */
function besidesOf(
  { extras = {} }: NodeSizePriceDto,
  diskGb: number,
  withVat: boolean,
): Amount | null {
  let sum = ZERO;
  for (const [price, times] of [
    [extras.address, 1],
    [extras.diskPerGb, diskGb],
  ] as const) {
    if (price === undefined) continue;
    const net = num(price?.net);
    if (net === null) return null;
    const gross = withVat ? num(price?.gross) : null;
    sum = addAmount(sum, {
      net: net * times,
      gross: gross === null ? null : gross * times,
    });
  }
  return sum;
}

/**
 * Prices for costs, read from the providers and nowhere else.
 *
 * A figure a provider does not publish is null, never a guess: no VAT rate for
 * a catalogue that prints none, no storage rate for a provider whose volumes
 * Flui cannot price.
 */
@Injectable()
export class CostRatesService {
  private readonly logger = new Logger(CostRatesService.name);
  private readonly catalogues = new KeptAnswers<NodeSizeDto[]>(
    CACHE_TTL_MS,
    RETRY_MS,
    (place, { message }) =>
      this.logger.warn(`Price list unavailable for ${place}: ${message}`),
    (sizes) => !lacksPrices(sizes),
  );
  private readonly pricing = new KeptAnswers<PricingDto | null>(
    CACHE_TTL_MS,
    RETRY_MS,
    (place, { message }) =>
      this.logger.warn(`Pricing unavailable for ${place}: ${message}`),
  );

  constructor(
    private readonly providerFactory: ProviderFactory,
    private readonly capabilities: CapabilitiesProviderFactory,
  ) {}

  isPriced(provider: string): boolean {
    if (!billingOf(provider)) return false;
    return (this.providerFactory.getSupportedProviders() as string[]).includes(
      provider,
    );
  }

  /** The page where the provider publishes its prices. */
  async pricingUrl(provider: string): Promise<string | null> {
    try {
      const info = await this.capabilities
        .getCapabilitiesService(provider as CloudProvider)
        .getProviderInfo();
      return info.pricingUrl ?? null;
    } catch {
      return null;
    }
  }

  async vat(provider: string): Promise<VatInfo> {
    if (billingOf(provider)?.vat !== VAT_FROM_ACCOUNT) {
      return { included: false, ratePercent: null };
    }
    const pricing = await this.providerPricing(provider, null, PAGE_WAIT_MS);
    const rate = num(pricing?.vatRate);
    return {
      included: true,
      ratePercent: rate === null ? null : String(Number(rate.toFixed(2))),
    };
  }

  /** The price stamped on a lifetime first, the list price today otherwise. */
  async nodeRate(
    provider: string,
    serverType: string,
    region: string | null | undefined,
    location: string | null | undefined,
    stamped?: StampedNodePrice | null,
    diskGb?: number | null,
  ): Promise<NodeRate | null> {
    const list = () =>
      this.listNodePrice(
        provider,
        serverType,
        region,
        location,
        diskGb,
        PAGE_WAIT_MS,
      );
    if (stamped && Number.isFinite(stamped.hourlyNet)) {
      const besides = stamped.besides ?? (await list())?.besides;
      return {
        hourlyNet: stamped.hourlyNet,
        hourlyGross: stamped.hourlyGross ?? null,
        monthlyNet: stamped.monthlyNet ?? null,
        monthlyGross: stamped.monthlyGross ?? null,
        besides,
        basis:
          stamped.besides || !besides?.net
            ? (stamped.basis ?? 'recorded')
            : 'list',
      };
    }
    const today = await list();
    return today ? { ...today, basis: 'list' } : null;
  }

  async volumeRate(
    provider: string,
    region: string | null | undefined,
    stamped?: StampedVolumePrice | null,
  ): Promise<VolumeRate | null> {
    if (stamped && Number.isFinite(stamped.perGbMonthNet)) {
      return {
        perGbMonthNet: stamped.perGbMonthNet,
        perGbMonthGross: stamped.perGbMonthGross ?? null,
      };
    }
    return this.listVolumePrice(provider, region, PAGE_WAIT_MS);
  }

  async stampNode(
    provider: string,
    serverType: string,
    region: string | null | undefined,
    location: string | null | undefined,
    basis: PriceBasis,
    diskGb?: number | null,
  ): Promise<StampedNodePrice | null> {
    const list = await this.listNodePrice(
      provider,
      serverType,
      region,
      location,
      diskGb,
    );
    return list ? { ...list, basis, pricedAt: new Date().toISOString() } : null;
  }

  async stampVolume(
    provider: string,
    region: string | null | undefined,
    basis: PriceBasis,
  ): Promise<StampedVolumePrice | null> {
    const list = await this.listVolumePrice(provider, region);
    return list ? { ...list, basis, pricedAt: new Date().toISOString() } : null;
  }

  private async listNodePrice(
    provider: string,
    serverType: string,
    region: string | null | undefined,
    location: string | null | undefined,
    diskGb?: number | null,
    waitMs?: number,
  ): Promise<Omit<NodeRate, 'basis'> | null> {
    const billing = billingOf(provider);
    if (!billing || !serverType || !this.isPriced(provider)) return null;
    const sizes = await this.catalogue(provider, region || location, waitMs);
    const size = sizes.find(
      (s) => s.name === serverType || s.id === serverType,
    );
    if (!size?.prices?.length) return null;
    const price =
      (region ? priceIn(size.prices, region) : undefined) ??
      (location ? priceIn(size.prices, location) : undefined) ??
      size.prices[0];
    const hourlyNet = num(price.priceHourly?.net);
    if (hourlyNet === null) return null;
    const withVat = billing.vat === VAT_FROM_ACCOUNT;
    const besides = besidesOf(price, diskGb ?? size.disk, withVat);
    if (!besides) return null;
    return {
      hourlyNet,
      hourlyGross: withVat ? num(price.priceHourly?.gross) : null,
      monthlyNet: num(price.priceMonthly?.net),
      monthlyGross: withVat ? num(price.priceMonthly?.gross) : null,
      besides,
    };
  }

  /**
   * The provider's own storage price: from its pricing API where it has one,
   * else from the block-storage price its catalogue declares on network-disk
   * sizes. A provider with neither has volumes Flui does not price.
   */
  private async listVolumePrice(
    provider: string,
    region: string | null | undefined,
    waitMs?: number,
  ): Promise<VolumeRate | null> {
    const billing = billingOf(provider);
    if (!billing || !this.isPriced(provider)) return null;
    const pricing = await this.providerPricing(provider, region, waitMs);
    const fromPricing = num(pricing?.volumePerGbMonth?.net);
    if (fromPricing !== null) {
      return {
        perGbMonthNet: fromPricing,
        perGbMonthGross:
          billing.vat === VAT_FROM_ACCOUNT
            ? num(pricing?.volumePerGbMonth?.gross)
            : null,
      };
    }
    const sizes = await this.catalogue(provider, region, waitMs);
    const declared = num(
      sizes
        .map((s) => priceIn(s.prices, region)?.extras?.diskPerGb)
        .find(Boolean)?.net,
    );
    if (declared === null) return null;
    return { perGbMonthNet: declared, perGbMonthGross: null };
  }

  private async catalogue(
    provider: string,
    place: string | null | undefined,
    waitMs?: number,
  ): Promise<NodeSizeDto[]> {
    const read = async () => {
      const service = this.providerFactory.getProvider(
        provider as CloudProvider,
      );
      if (!service.getNodeSizes) return [];
      if (!place) return service.getNodeSizes(false);
      try {
        return await service.getNodeSizes(false, place);
      } catch (error) {
        if (!isUnknownPlace(error)) throw error;
        return service.getNodeSizes(false);
      }
    };
    const key = `${provider} ${place ?? ''}`.trim();
    return (await this.catalogues.get(key, read, waitMs)) ?? [];
  }

  private async providerPricing(
    provider: string,
    region: string | null | undefined,
    waitMs?: number,
  ): Promise<PricingDto | null> {
    const read = async () => {
      const service = this.providerFactory.getProvider(
        provider as CloudProvider,
      );
      return (
        (await service.getPricing?.({ region: region ?? undefined })) ?? null
      );
    };
    const key = `${provider} ${region ?? ''}`.trim();
    return (await this.pricing.get(key, read, waitMs)) ?? null;
  }
}

/** A cluster can carry the name of a place its provider no longer has. */
const isUnknownPlace = (error: unknown) =>
  error instanceof ModuleCallError &&
  (error.code === 'invalid_request' || error.code === 'not_found');
