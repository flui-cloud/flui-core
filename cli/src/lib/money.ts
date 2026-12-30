const SIGNS: Record<string, string> = { EUR: '€', USD: '$' };

export function currencySign(currency = 'EUR'): string {
  return SIGNS[currency] ?? currency;
}

/**
 * An amount in the currency the API names, euros when an older installation
 * names none. Without `decimals` the value is written as it is.
 */
export function money(
  value: number | string,
  currency = 'EUR',
  decimals?: number,
): string {
  const text =
    decimals === undefined ? String(value) : Number(value).toFixed(decimals);
  const sign = SIGNS[currency];
  return sign ? `${sign}${text}` : `${text} ${currency}`;
}
