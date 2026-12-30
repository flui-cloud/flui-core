import {
  ModuleProvider,
  moduleProvider,
} from '../../../providers/core/known-providers';
import { CloudProvider } from '../../../providers/enums/cloud-provider.enum';

/**
 * How VAT reaches the prices Flui reads for a provider.
 *
 * - `provider-account`: the provider's pricing API returns every price net and
 *   gross, gross computed with the VAT rate of the account (Hetzner's
 *   `GET /pricing` names it as `vat_rate`).
 * - `excluded`: the catalogue Flui reads publishes prices without VAT and no
 *   rate beside them (Scaleway's instance catalogue, OVH's ordering catalogue).
 *   Flui never guesses a rate, so these amounts are shown excluding VAT.
 */
export type VatSource = 'provider-account' | 'excluded';

export interface ProviderBilling {
  /** ISO 4217 code of every price the provider publishes. */
  currency: string;
  /** A node is billed by the hour but never more than its monthly price in one calendar month. */
  capsAtMonthlyPrice: boolean;
  vat: VatSource;
  /** Whether a server that is off costs what it costs running. */
  billsStoppedServers: boolean;
  /** One sentence for a person, about how this provider turns hours into a bill. */
  billedAs: string;
}

const CAPPED =
  'Billed by the hour, never more than the monthly price in one month';

/**
 * Only providers whose node prices Flui can read. Contabo exposes no price
 * list to Flui and BYOS machines are paid to whoever hosts them, so neither is
 * here: their lifetimes are counted but never priced.
 *
 * OVH instances are hourly without a cap unless monthly billing is chosen on
 * the instance, which Flui never does.
 */
export const PROVIDER_BILLING: Partial<Record<string, ProviderBilling>> = {
  [CloudProvider.HETZNER]: {
    currency: 'EUR',
    capsAtMonthlyPrice: true,
    vat: 'provider-account',
    billsStoppedServers: true,
    billedAs: CAPPED,
  },
  [CloudProvider.SCALEWAY]: {
    currency: 'EUR',
    capsAtMonthlyPrice: true,
    vat: 'excluded',
    billsStoppedServers: false,
    billedAs: CAPPED,
  },
  [CloudProvider.OVH]: {
    currency: 'EUR',
    capsAtMonthlyPrice: false,
    vat: 'excluded',
    billsStoppedServers: true,
    billedAs: 'Billed by the hour, with no monthly cap',
  },
};

/** A module that names no currency publishes no price Flui could count. */
function billingFromModule(
  facts: ModuleProvider | undefined,
): ProviderBilling | null {
  const rules = facts?.billing;
  if (!rules?.currency) return null;
  const hourly = rules.monthlyCap
    ? CAPPED
    : 'Billed by the hour, with no monthly cap';
  return {
    currency: rules.currency,
    capsAtMonthlyPrice: rules.monthlyCap,
    vat: rules.vatIncluded ? 'provider-account' : 'excluded',
    billsStoppedServers: rules.stoppedServersBilled,
    billedAs: rules.cycle === 'monthly' ? 'Billed by the month' : hourly,
  };
}

export function billingOf(provider: string): ProviderBilling | null {
  return (
    PROVIDER_BILLING[provider] ?? billingFromModule(moduleProvider(provider))
  );
}

export function currencyOf(provider: string): string {
  return billingOf(provider)?.currency ?? 'EUR';
}

const SIGNS: Record<string, string> = { EUR: '€', USD: '$' };

/** An amount in a sentence; without `decimals` the value is written as it is. */
export function money(
  value: number | string,
  currency: string,
  decimals?: number,
): string {
  const text =
    decimals === undefined ? String(value) : Number(value).toFixed(decimals);
  const sign = SIGNS[currency];
  return sign ? `${sign}${text}` : `${text} ${currency}`;
}

/** What stopping servers does to the bill, in one sentence for a person. */
export function costWhileStopped(provider: string): string {
  const bills =
    billingOf(provider)?.billsStoppedServers ??
    moduleProvider(provider)?.billsStoppedServers;
  if (bills === undefined) {
    return 'Whether a stopped server is charged depends on who hosts it.';
  }
  return bills
    ? 'This provider charges for stopped servers as if they were running: stopping them saves nothing.'
    : 'This provider does not charge for stopped servers. It still charges for their volumes and public addresses.';
}
