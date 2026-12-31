import { Logger } from '@nestjs/common';
import type { NodeSizeDto, PriceExtrasDto } from '../dto/node-size.dto';
import type { PricingDto } from '../dto/pricing.dto';
import { HOURS_A_MONTH } from '../pricing/server-price.core';
import type { BillingRules, Money, PricesResult } from './contract.generated';
import type { ModuleGateway } from './provider-modules';

const KEPT_MS = 60 * 60 * 1000;

const priceOf = (money: Money, times = 1) => ({
  net: String(Number(money.net) * times),
  gross: String(Number(money.gross ?? money.net) * times),
});

/** What a place charges beside its machines, asked once an hour. */
export class ModulePrices {
  private readonly logger: Logger;
  private readonly kept = new Map<
    string,
    { at: number; prices: Promise<PricesResult> }
  >();

  constructor(private readonly module: ModuleGateway) {
    this.logger = new Logger(`${module.descriptor.name} module`);
  }

  private get rules(): BillingRules | undefined {
    return this.module.descriptor.billing;
  }

  async in(location: string): Promise<PricesResult> {
    const known = this.kept.get(location);
    if (known && Date.now() - known.at < KEPT_MS) return known.prices;
    const prices = this.module.call('catalogue.prices', { location });
    this.kept.set(location, { at: Date.now(), prices });
    prices.catch(() => this.kept.delete(location));
    return prices;
  }

  /** Null for what is charged and has no price that can be read. */
  async extras(location: string): Promise<PriceExtrasDto | undefined> {
    const { addressBilled, systemDiskBilled } = this.rules ?? {};
    if (!addressBilled && !systemDiskBilled) return undefined;
    const prices = await this.in(location).catch((error: Error) => {
      this.logger.warn(`No prices for ${location}: ${error.message}`);
      return {} as PricesResult;
    });
    const { addressPerMonth, addressPerHour, volumePerGbMonth } = prices;
    const hourly = addressPerHour
      ? priceOf(addressPerHour, HOURS_A_MONTH)
      : null;
    return {
      ...(addressBilled && {
        address: addressPerMonth ? priceOf(addressPerMonth) : hourly,
      }),
      ...(systemDiskBilled && {
        diskPerGb: volumePerGbMonth ? priceOf(volumePerGbMonth) : null,
      }),
    };
  }

  /** The sizes, with what each place charges beside them. */
  async completing(sizes: NodeSizeDto[]): Promise<NodeSizeDto[]> {
    const places = new Set(
      sizes.flatMap(({ prices }) => prices.map((p) => p.location)),
    );
    const extras = new Map(
      await Promise.all(
        [...places].map(
          async (place) => [place, await this.extras(place)] as const,
        ),
      ),
    );
    return sizes.map((size) => ({
      ...size,
      prices: size.prices.map((price) => ({
        ...price,
        extras: extras.get(price.location),
      })),
    }));
  }

  async asPricing(location: string | undefined): Promise<PricingDto> {
    const prices = await this.in(location ?? '');
    return {
      provider: this.module.descriptor.id,
      currency: this.rules?.currency ?? '',
      vatRate: prices.vatRate ?? '',
      serverTypes: [],
      volumePerGbMonth:
        prices.volumePerGbMonth && priceOf(prices.volumePerGbMonth),
    };
  }
}
