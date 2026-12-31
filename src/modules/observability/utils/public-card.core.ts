/** Cards made by software on a server: their traffic is counted on a real one. */
export const SOFTWARE_CARDS =
  'lo|cni.*|veth.*|flannel.*|docker.*|kube-ipvs.*|tunl.*|cilium.*|nodelocaldns.*|dummy.*|flui.*|wg.*|br-.*|virbr.*|tap.*|fwbr.*|fwln.*|fwpr.*';

/**
 * The card a server reaches the internet through. Providers name it after the
 * slot it sits in (`eth0`, `enp1s0`, `ens5`), and a private card is always
 * plugged in after it, so the lowest one is the public one.
 */
export function publicCardOf(cards: Iterable<string>): string | null {
  const real = [...cards].filter(
    (card) => !new RegExp(`^(${SOFTWARE_CARDS})$`).test(card),
  );
  if (real.includes('eth0')) return 'eth0';
  real.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  return real[0] ?? null;
}
