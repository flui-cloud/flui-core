jest.mock('@kubernetes/client-node', () => ({}));

import { load } from 'js-yaml';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { AcmeCertificateService } from '../../providers/services/acme-certificate.service';
import { ClusterDnsZoneService } from './cluster-dns-zone.service';

const FLUI_API = 'APIService/v1alpha1.acme.flui.cloud';
const HETZNER_API = 'APIService/v1alpha1.acme.hetzner.com';
const FLUI_DEPLOYMENT = 'Deployment/flui-certificate-webhook';
const PRODUCTION = 'ClusterIssuer/letsencrypt-production-wildcard';
const STAGING = 'ClusterIssuer/letsencrypt-staging-wildcard';

const answering = (status: string) => ({
  status: { conditions: [{ type: 'Available', status }] },
});

/** A cluster as its objects by kind and name; one that is an Error fails to be read. */
function make(objects: Record<string, unknown>, held: string[] = []) {
  const service = Object.create(
    ClusterDnsZoneService.prototype,
  ) as ClusterDnsZoneService;
  const secrets = new Map(held.map((name) => [name, 'old-key']));
  const applied: string[] = [];
  const zone: { status?: string; message?: string } = {};
  const read = (id: string) => {
    if (objects[id] instanceof Error) throw objects[id];
    return objects[id] ?? null;
  };
  Object.assign(service, {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    clusterRepository: { findOne: jest.fn(async () => ({ id: 'c-1' })) },
    getKubeconfig: jest.fn(async () => 'kubeconfig'),
    getZonesForCluster: jest.fn(async () => [
      {
        id: 'a-1',
        wildcardCertificate: true,
        dnsZone: { dnsProvider: DnsProvider.HETZNER, zoneName: 'one.dev' },
      },
    ]),
    setZoneReconciliationStatusByClusterId: jest.fn(async () => undefined),
    updateReconciliationStatus: jest.fn(
      async (_id: string, status: string, message?: string) => {
        Object.assign(zone, { status, message });
      },
    ),
    watchIssuers: jest.fn(async () => undefined),
    dnsIssuerNames: [
      'letsencrypt-staging-wildcard',
      'letsencrypt-production-wildcard',
    ],
    acmeCertificateService: new AcmeCertificateService(),
    credentialProvider: { getActiveApiToken: jest.fn(async () => 'new-key') },
    kubernetesService: {
      getResource: jest.fn(async (_k: string, kind: string, name: string) =>
        read(`${kind}/${name}`),
      ),
      secretExists: jest.fn(async (_k: string, name: string) =>
        secrets.has(name),
      ),
      waitForSecret: jest.fn(async () => undefined),
      applyManifest: jest.fn(async (_k: string, manifest: string) => {
        applied.push(manifest);
        const object = load(manifest) as any;
        if (object.kind === 'Secret') {
          secrets.set(object.metadata.name, object.stringData.token);
        } else {
          objects[`${object.kind}/${object.metadata.name}`] = {
            ...object,
            status: { conditions: [{ type: 'Ready', status: 'True' }] },
          };
        }
      }),
    },
  });
  const setUp = async () => {
    await service.applyDnsSecret('c-1');
    await service.applyDnsIssuersOnly('c-1', { acmeEmail: 'ops@one.dev' });
  };
  const groups = () =>
    [STAGING, PRODUCTION].map(
      (id) => (objects[id] as any).spec.acme.solvers[0].dns01.webhook.groupName,
    );
  const refresh = () => (service as any).refreshAssignmentStatuses('c-1');
  return { service, objects, secrets, applied, zone, setUp, groups, refresh };
}

const HETZNER = 'acme.hetzner.com';
const FLUI = 'acme.flui.cloud';
const withBoth = () => ({
  [HETZNER_API]: answering('True'),
  [FLUI_API]: answering('True'),
  [FLUI_DEPLOYMENT]: {},
});

describe('the webhook that answers for wildcard certificates', () => {
  it('stays the one of the provider, word for word, on a cluster without the one of Flui', async () => {
    const h = make({ [HETZNER_API]: answering('True') });
    await h.setUp();
    expect([...h.secrets]).toEqual([['hetzner-secret', 'new-key']]);
    expect(h.applied).toHaveLength(3);
    expect(h.applied[0]).toBe(
      '{"apiVersion":"v1","kind":"Secret","metadata":{"name":"hetzner-secret","namespace":"cert-manager","labels":{"managed-by":"flui-cloud"}},"stringData":{"token":"new-key"}}',
    );
    for (const manifest of h.applied.slice(1)) {
      expect(manifest).toContain(`    solvers:
      - dns01:
          webhook:
            groupName: acme.hetzner.com
            solverName: hetzner
            config:
              tokenSecretKeyRef:
                name: hetzner-secret
                key: token
        selector:
          dnsZones:
            - "one.dev"
      - http01:`);
      expect(manifest).not.toContain('flui.cloud');
    }
  });

  it('is the one of Flui where it is installed and answers, with a key of its own', async () => {
    const h = make(withBoth());
    await h.setUp();
    expect(h.groups()).toEqual([FLUI, FLUI]);
    expect((h.objects[PRODUCTION] as any).spec.acme.solvers[0]).toEqual({
      dns01: {
        webhook: {
          groupName: 'acme.flui.cloud',
          solverName: 'dns01',
          config: {
            provider: 'hetzner',
            credentialSecretRef: { name: 'flui-dns-hetzner' },
          },
        },
      },
      selector: { dnsZones: ['one.dev'] },
    });
    expect([...h.secrets]).toEqual([
      ['hetzner-secret', 'new-key'],
      ['flui-dns-hetzner', 'new-key'],
    ]);
  });

  it('does not need the one of the provider', async () => {
    const h = make({ ...withBoth(), [HETZNER_API]: null });
    await h.setUp();
    expect(h.groups()).toEqual([FLUI, FLUI]);
  });

  it('stays the one of the provider while the one of Flui has never answered', async () => {
    const h = make({ ...withBoth(), [FLUI_API]: answering('False') });
    await h.setUp();
    expect(h.groups()).toEqual([HETZNER, HETZNER]);
    expect([...h.secrets.keys()]).toEqual(['hetzner-secret']);
  });

  it.each([
    ['does not answer for a moment', answering('False')],
    ['cannot be asked about', new Error('timeout')],
  ])('is not changed when the one of Flui %s', async (_, api) => {
    const h = make(withBoth());
    await h.setUp();
    h.objects[FLUI_API] = api;
    await h.setUp();
    expect(h.groups()).toEqual([FLUI, FLUI]);
  });

  it('keeps an issuer of the provider when the cluster cannot be asked', async () => {
    const h = make({
      [HETZNER_API]: answering('True'),
      [FLUI_API]: new Error('timeout'),
    });
    await h.setUp();
    expect(h.groups()).toEqual([HETZNER, HETZNER]);
  });

  it('changes nothing when neither the webhook nor the issuer can be read', async () => {
    const h = make(withBoth());
    await h.setUp();
    h.objects[FLUI_API] = new Error('timeout');
    h.objects[PRODUCTION] = new Error('timeout');
    const before = h.applied.length;
    await expect(
      h.service.applyDnsIssuersOnly('c-1', { acmeEmail: 'ops@one.dev' }),
    ).rejects.toThrow('timeout');
    expect(h.applied).toHaveLength(before);
  });

  it.each([
    ['its API', { [FLUI_API]: null }],
    [
      'its Deployment',
      { [FLUI_API]: answering('False'), [FLUI_DEPLOYMENT]: null },
    ],
  ])(
    'goes back to the one of the provider once the cluster lost %s',
    async (_, lost) => {
      const h = make(withBoth());
      await h.setUp();
      Object.assign(h.objects, lost);
      await h.setUp();
      expect(h.groups()).toEqual([HETZNER, HETZNER]);
    },
  );

  it('is never the one of Flui without the key it reads', async () => {
    const h = make(withBoth(), ['hetzner-secret']);
    await h.service.applyDnsIssuersOnly('c-1', { acmeEmail: 'ops@one.dev' });
    expect(h.groups()).toEqual([HETZNER, HETZNER]);
  });
});

describe('the status of a wildcard zone', () => {
  const withoutProvider = () => ({ ...withBoth(), [HETZNER_API]: null });

  it('is in sync through the webhook of Flui alone', async () => {
    const h = make(withoutProvider());
    await h.setUp();
    expect(h.zone).toEqual({ status: ReconciliationStatus.IN_SYNC });
  });

  it('stays in sync while the webhook of Flui does not answer for a moment', async () => {
    const h = make(withoutProvider());
    await h.setUp();
    h.objects[FLUI_API] = answering('False');
    await h.refresh();
    expect(h.zone).toEqual({ status: ReconciliationStatus.IN_SYNC });
  });

  it.each([
    [
      'its webhook',
      (h: ReturnType<typeof make>) => (h.objects[FLUI_API] = null),
    ],
    [
      'the key it reads',
      (h: ReturnType<typeof make>) => h.secrets.delete('flui-dns-hetzner'),
    ],
  ])(
    'is an error once Flui lost %s and the provider has none',
    async (_, lose) => {
      const h = make(withoutProvider());
      await h.setUp();
      lose(h);
      await h.refresh();
      expect(h.zone.status).toBe(ReconciliationStatus.ERROR);
      expect(h.zone.message).toContain('"acme.hetzner.com" is not installed');
    },
  );

  it('is an error while one of the two issuers still needs the provider', async () => {
    const h = make(withBoth());
    await h.setUp();
    const production = h.objects[PRODUCTION] as any;
    production.spec.acme.solvers[0].dns01.webhook.groupName = HETZNER;
    Object.assign(h.objects, {
      [FLUI_API]: answering('False'),
      [HETZNER_API]: null,
    });
    await h.refresh();
    expect(h.zone.status).toBe(ReconciliationStatus.ERROR);
  });
});

describe('a DNS key that changes', () => {
  it.each([
    [['hetzner-secret', 'flui-dns-hetzner']],
    [['hetzner-secret']],
    [['flui-dns-hetzner']],
  ])('is written over every copy the cluster holds: %j', async (held) => {
    const h = make({}, held);
    expect(await h.service.refreshDnsKey('c-1', DnsProvider.HETZNER)).toBe(
      true,
    );
    expect([...h.secrets]).toEqual(held.map((name) => [name, 'new-key']));
  });

  it('is not put on a cluster that holds none', async () => {
    const h = make(withBoth());
    expect(await h.service.refreshDnsKey('c-1', DnsProvider.HETZNER)).toBe(
      false,
    );
    expect(h.secrets.size).toBe(0);
  });
});
