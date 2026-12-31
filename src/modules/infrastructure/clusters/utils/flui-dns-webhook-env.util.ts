/**
 * Asks the installer of one new cluster for Flui's own DNS-01 webhook: the one
 * named in FLUI_DNS_WEBHOOK_CLUSTER. The boot script of any other cluster stays
 * as it was.
 */
export function fluiDnsWebhookEnv(clusterName: string): Record<string, string> {
  const chosen = process.env.FLUI_DNS_WEBHOOK_CLUSTER?.trim();
  return chosen && chosen === clusterName
    ? { INSTALL_FLUI_DNS_WEBHOOK: 'true' }
    : {};
}
