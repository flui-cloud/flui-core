jest.mock('@kubernetes/client-node', () => ({}));

import { NoSavedKeyException } from '../../providers/utils/no-saved-key.exception';
import { ClusterDnsZoneService } from './cluster-dns-zone.service';
import { AcmeCertificateService } from '../../providers/services/acme-certificate.service';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';

function make(opts: { dnsKey?: boolean; present?: boolean; fails?: boolean }) {
  const service = Object.create(
    ClusterDnsZoneService.prototype,
  ) as ClusterDnsZoneService;
  const applied: string[] = [];
  const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  Object.assign(service, {
    logger,
    clusterRepository: { findOne: jest.fn(async () => ({ id: 'c-1' })) },
    getKubeconfig: jest.fn(async () => 'kubeconfig'),
    acmeCertificateService: new AcmeCertificateService(),
    credentialProvider: {
      getActiveApiToken: jest.fn(async (_p: string, purpose: string) => {
        if (purpose === 'dns' && !opts.dnsKey) throw new NoSavedKeyException();
        return `token-of-${purpose}`;
      }),
    },
    kubernetesService: {
      secretExists: jest.fn(async () => opts.present ?? true),
      applyManifest: jest.fn(async (_k: string, manifest: string) => {
        if (opts.fails) throw new Error('cluster unreachable');
        applied.push(manifest);
      }),
      waitForSecret: jest.fn(async () => undefined),
    },
  });
  return { service, applied, logger };
}

const holds = (manifest: string, token: string) =>
  manifest.includes(token) ||
  manifest.includes(Buffer.from(token).toString('base64'));

describe('the DNS key a cluster keeps for its certificates', () => {
  it('is the one connected for DNS', async () => {
    const h = make({ dnsKey: true });
    expect(await h.service.refreshDnsKey('c-1', DnsProvider.HETZNER)).toBe(
      true,
    );
    expect(holds(h.applied[0], 'token-of-dns')).toBe(true);
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  it('is the account key otherwise, and the log says so', async () => {
    const h = make({});
    await h.service.refreshDnsKey('c-1', DnsProvider.HETZNER);
    expect(holds(h.applied[0], 'token-of-compute')).toBe(true);
    expect(h.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('--for dns'),
    );
  });

  it('is not put on a cluster that never held one', async () => {
    const h = make({ dnsKey: true, present: false });
    expect(await h.service.refreshDnsKey('c-1', DnsProvider.HETZNER)).toBe(
      false,
    );
    expect(h.applied).toEqual([]);
  });

  it('reports a cluster it could not reach', async () => {
    await expect(
      make({ fails: true }).service.refreshDnsKey('c-1', DnsProvider.HETZNER),
    ).rejects.toThrow('cluster unreachable');
  });
});
