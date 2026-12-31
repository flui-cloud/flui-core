import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { AcmeCertificateService } from '../../providers/services/acme-certificate.service';

export const FLUI_DNS_WEBHOOK_DEPLOYMENT = 'flui-certificate-webhook';
const FLUI_GROUP = 'acme.flui.cloud';
const NAMESPACE = 'cert-manager';

/**
 * What a cluster says of Flui's own DNS-01 webhook. `unsettled` is a webhook
 * that is there but does not answer, or a cluster that could not be asked:
 * neither says that an issuer has to change.
 */
export type FluiDnsWebhookState = 'available' | 'absent' | 'unsettled';

type Reader = Pick<KubernetesService, 'getResource' | 'secretExists'>;

export async function readFluiDnsWebhook(
  kubernetes: Reader,
  kubeconfig: string,
): Promise<FluiDnsWebhookState> {
  try {
    const api = await kubernetes.getResource(
      kubeconfig,
      'APIService',
      `v1alpha1.${FLUI_GROUP}`,
      '',
    );
    if (!api) return 'absent';
    const conditions: Array<{ type?: string; status?: string }> =
      api.status?.conditions ?? [];
    if (conditions.some((c) => c.type === 'Available' && c.status === 'True')) {
      return 'available';
    }
    const deployment = await kubernetes.getResource(
      kubeconfig,
      'Deployment',
      FLUI_DNS_WEBHOOK_DEPLOYMENT,
      NAMESPACE,
    );
    return deployment ? 'unsettled' : 'absent';
  } catch {
    return 'unsettled';
  }
}

/** Whether an issuer already sends the challenges of a provider to Flui's webhook. */
export function issuerUsesFluiWebhook(
  issuer: Record<string, any> | null,
  dnsProvider: DnsProvider,
): boolean {
  const solvers: any[] = issuer?.spec?.acme?.solvers ?? [];
  return solvers.some((solver) => {
    const webhook = solver?.dns01?.webhook;
    return (
      webhook?.groupName === FLUI_GROUP &&
      webhook?.config?.provider === dnsProvider
    );
  });
}

/**
 * Whether one issuer should use Flui's webhook for a provider. It never does
 * without the webhook and the key it reads; while the webhook is unsettled the
 * issuer stays on what it uses now.
 */
export async function usesFluiWebhook(
  kubernetes: Reader,
  acme: AcmeCertificateService,
  kubeconfig: string,
  dnsProvider: DnsProvider,
  state: FluiDnsWebhookState,
  readIssuer: () => Promise<Record<string, any> | null>,
): Promise<boolean> {
  const webhook = acme.getFluiDns01WebhookConfig(dnsProvider);
  if (!webhook || state === 'absent') return false;
  if (
    state === 'unsettled' &&
    !issuerUsesFluiWebhook(await readIssuer(), dnsProvider)
  ) {
    return false;
  }
  return kubernetes.secretExists(kubeconfig, webhook.secretName, NAMESPACE);
}
