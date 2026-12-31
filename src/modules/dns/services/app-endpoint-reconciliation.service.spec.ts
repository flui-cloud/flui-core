// Pulled in transitively and ship ESM that jest won't parse; unused on this path.
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { AppEndpointReconciliationService } from './app-endpoint-reconciliation.service';
import {
  DnsRecordInfo,
  DnsRecordType,
} from '../../providers/interfaces/dns-provider.interface';

/**
 * Regression cover for the stale-A-record incident: a rebuilt control cluster
 * left the decommissioned one's IP answering alongside the live one, so DNS
 * round-robin blackholed roughly half of every request to auth/api/dashboard.
 */
describe('AppEndpointReconciliationService.writePrimaryRecord', () => {
  const ZONE_ID = 'zone-1';
  const LIVE_IP = '62.238.51.202';
  const DEAD_IP = '142.132.180.30';

  const staleRecord: DnsRecordInfo = {
    recordId: `auth/A:${DEAD_IP}`,
    zoneId: ZONE_ID,
    type: DnsRecordType.A,
    name: 'auth',
    value: DEAD_IP,
    ttl: 300,
  };

  function build(
    dnsProvider: Record<string, jest.Mock>,
    sandbox = false,
    holding = false,
  ) {
    const factory = {
      forZoneOrFail: jest.fn().mockReturnValue(dnsProvider),
    };
    // Only the provider factory is exercised by this path.
    const service = new AppEndpointReconciliationService(
      null as never,
      {
        readObject: jest
          .fn()
          .mockResolvedValue(holding ? { kind: 'Middleware' } : null),
      } as never,
      null as never,
      factory as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      { exists: jest.fn().mockResolvedValue(sandbox) } as never,
      null as never,
    );
    return service;
  }

  const write = (
    service: AppEndpointReconciliationService,
    dnsRecordId: string | null,
    values: string[] = [LIVE_IP],
    ttl = 300,
  ) =>
    (
      service as unknown as {
        writePrimaryRecord: (...a: unknown[]) => Promise<DnsRecordInfo>;
      }
    ).writePrimaryRecord(
      { id: 'ep-1', fqdn: 'auth.flui.cloud', dnsRecordId, dnsRecordType: 'A' },
      {
        providerZoneId: ZONE_ID,
        zoneName: 'flui.cloud',
        dnsProvider: 'hetzner',
      },
      { id: 'cluster-new' },
      'auth',
      values,
      ttl,
    );

  const defaults = () => ({
    listRecords: jest.fn().mockResolvedValue([]),
    setRecordValues: jest
      .fn()
      .mockImplementation(async (c: { values: string[] }) =>
        c.values.map((value) => ({ ...c, value })),
      ),
  });

  // The bug: dropping the cluster cascaded dnsRecordId away, and the Hetzner
  // adapter appended to the RRSet instead of replacing the dead value.
  it('replaces a dead cluster’s value instead of answering with both', async () => {
    const provider = {
      ...defaults(),
      listRecords: jest.fn().mockResolvedValue([staleRecord]),
    };

    await write(build(provider), null);

    expect(provider.setRecordValues).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'auth', values: [LIVE_IP] }),
    );
  });

  it('labels the record to the cluster that now owns it', async () => {
    const provider = {
      ...defaults(),
      listRecords: jest.fn().mockResolvedValue([staleRecord]),
    };

    await write(build(provider), null);

    expect(provider.setRecordValues).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.objectContaining({ 'flui-cluster-id': 'cluster-new' }),
      }),
    );
  });

  it('writes the record when nothing answers for that name yet', async () => {
    const provider = defaults();

    await write(build(provider), null);

    expect(provider.setRecordValues).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'auth', values: [LIVE_IP] }),
    );
  });

  it('writes nothing when the record already points at the right IP', async () => {
    const provider = {
      ...defaults(),
      listRecords: jest
        .fn()
        .mockResolvedValue([{ ...staleRecord, value: LIVE_IP }]),
    };

    await write(build(provider), null);

    expect(provider.setRecordValues).not.toHaveBeenCalled();
  });

  it('still writes when the zone cannot be listed', async () => {
    const provider = {
      ...defaults(),
      listRecords: jest.fn().mockRejectedValue(new Error('403')),
    };

    await write(build(provider), null);

    expect(provider.setRecordValues).toHaveBeenCalled();
  });

  it('drops the stale value of a name that already answers with two', async () => {
    const provider = {
      ...defaults(),
      listRecords: jest
        .fn()
        .mockResolvedValue([
          staleRecord,
          { ...staleRecord, recordId: `auth/A:${LIVE_IP}`, value: LIVE_IP },
        ]),
    };

    await write(build(provider), null);

    expect(provider.setRecordValues).toHaveBeenCalledWith(
      expect.objectContaining({ values: [LIVE_IP] }),
    );
  });

  it('points the name at every node that takes traffic', async () => {
    const provider = defaults();
    const other = '62.238.51.203';

    await write(build(provider), null, [LIVE_IP, other], 60);

    expect(provider.setRecordValues).toHaveBeenCalledWith(
      expect.objectContaining({ values: [LIVE_IP, other], ttl: 60 }),
    );
  });

  it('sends only endpoints in a sandbox tenancy through the trial notice and noindex', async () => {
    const endpoint = {
      clusterId: 'cluster-1',
      k8sNamespace: 'user-guest-abc123',
    };
    const resolve = (service: AppEndpointReconciliationService) =>
      (
        service as unknown as {
          sandboxMiddlewareRefs: (
            value: typeof endpoint,
            kubeconfig: string,
          ) => Promise<string[]>;
        }
      ).sandboxMiddlewareRefs(endpoint, 'kubeconfig');

    await expect(resolve(build(defaults(), true))).resolves.toEqual([
      'user-guest-abc123-sandbox-notice@kubernetescrd',
      'user-guest-abc123-sandbox-noindex@kubernetescrd',
    ]);
    await expect(resolve(build(defaults(), false))).resolves.toEqual([]);
  });

  it('adds the holding page last, and only once its middleware is on the cluster', async () => {
    const endpoint = {
      clusterId: 'cluster-1',
      k8sNamespace: 'user-guest-abc123',
    };
    const refs = await (
      build(defaults(), true, true) as unknown as {
        sandboxMiddlewareRefs: (
          value: typeof endpoint,
          kubeconfig: string,
        ) => Promise<string[]>;
      }
    ).sandboxMiddlewareRefs(endpoint, 'kubeconfig');
    expect(refs).toEqual([
      'user-guest-abc123-sandbox-notice@kubernetescrd',
      'user-guest-abc123-sandbox-noindex@kubernetescrd',
      'flui-system-flui-holding@kubernetescrd',
    ]);
  });
});

describe('AppEndpointReconciliationService.deleteEndpointResources', () => {
  function build(
    deleteRecord: jest.Mock,
    serviceLabels?: Record<string, string>,
  ) {
    const endpoint = {
      id: 'endpoint-1',
      clusterId: 'cluster-1',
      fqdn: 'guest.example.test',
      k8sNamespace: 'user-guest-abc123',
      k8sServiceName: 'guest-svc',
      endpointType: 'public',
      certificateRequired: false,
      gatewayConfig: null,
      dnsRecordId: 'guest/A:192.0.2.10',
      dnsRecordType: 'A',
      clusterDnsZone: {
        dnsZone: {
          dnsProvider: 'hetzner',
          providerZoneId: 'zone-1',
          zoneName: 'example.test',
        },
      },
    };
    const appEndpoints = {
      getEndpoint: jest.fn().mockResolvedValue(endpoint),
      clearDnsRecord: jest.fn().mockResolvedValue(undefined),
      otherRoutesOnHost: jest.fn().mockResolvedValue([]),
    };
    const k8s = {
      deleteResource: jest.fn().mockResolvedValue(undefined),
      getResource: jest
        .fn()
        .mockResolvedValue(
          serviceLabels ? { metadata: { labels: serviceLabels } } : null,
        ),
      patchKubeconfigServer: jest.fn().mockReturnValue('kubeconfig'),
    };
    const service = new AppEndpointReconciliationService(
      {
        findOne: jest
          .fn()
          .mockResolvedValue({ id: 'cluster-1', kubeconfigEncrypted: 'enc' }),
      } as never,
      k8s as never,
      { decrypt: jest.fn().mockReturnValue('kubeconfig') } as never,
      {
        forZoneOrFail: jest.fn().mockReturnValue({ deleteRecord }),
      } as never,
      null as never,
      appEndpoints as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      {
        fanOutDeleteToReplicas: jest.fn().mockResolvedValue(undefined),
      } as never,
      { allMiddlewareNames: jest.fn().mockReturnValue([]) } as never,
      null as never,
      null as never,
    );
    return { service, appEndpoints, k8s };
  }

  const deletedServices = (k8s: { deleteResource: jest.Mock }) =>
    k8s.deleteResource.mock.calls.filter((c) => c[1] === 'Service');

  it('clears the persisted DNS handle only after provider deletion succeeds', async () => {
    const deleteRecord = jest.fn().mockResolvedValue(undefined);
    const { service, appEndpoints } = build(deleteRecord);

    await expect(
      service.deleteEndpointResources('endpoint-1'),
    ).resolves.toEqual({ clusterCleaned: true });
    expect(deleteRecord).toHaveBeenCalledWith('zone-1', 'guest/A:192.0.2.10');
    expect(appEndpoints.clearDnsRecord).toHaveBeenCalledWith('endpoint-1');
  });

  it('answers that the cluster was not cleaned when it refuses, and still lets the DNS go', async () => {
    const deleteRecord = jest.fn().mockResolvedValue(undefined);
    const { service, k8s } = build(deleteRecord);
    k8s.deleteResource.mockRejectedValue(new Error('no route to host'));

    await expect(
      service.deleteEndpointResources('endpoint-1'),
    ).resolves.toEqual({ clusterCleaned: false });
    expect(deleteRecord).toHaveBeenCalled();
  });

  it('keeps the host’s DNS while another route still answers on it', async () => {
    const deleteRecord = jest.fn().mockResolvedValue(undefined);
    const { service, appEndpoints } = build(deleteRecord);
    appEndpoints.otherRoutesOnHost.mockResolvedValue([
      { id: 'endpoint-2', k8sNamespace: 'user-guest-abc123' },
    ]);

    await service.deleteEndpointResources('endpoint-1');
    expect(deleteRecord).not.toHaveBeenCalled();
    expect(appEndpoints.clearDnsRecord).toHaveBeenCalledWith('endpoint-1');
  });

  it('fails teardown and preserves the DNS handle when the provider refuses', async () => {
    const deleteRecord = jest
      .fn()
      .mockRejectedValue(new Error('provider down'));
    const { service, appEndpoints } = build(deleteRecord);

    await expect(service.deleteEndpointResources('endpoint-1')).rejects.toThrow(
      'provider down',
    );
    expect(appEndpoints.clearDnsRecord).not.toHaveBeenCalled();
  });

  describe('asked to leave what is not of the cluster', () => {
    const ours = {
      recordId: 'ours',
      name: 'guest',
      type: 'A',
      value: '192.0.2.10',
    };
    const theirs = { ...ours, recordId: 'theirs', value: '198.51.100.9' };
    const labelled = {
      ...theirs,
      recordId: 'labelled',
      labels: { 'managed-by': 'flui-cloud', 'flui-cluster-id': 'cluster-1' },
    };
    const withRecords = (records: object[]) => {
      const deleteRecord = jest.fn().mockResolvedValue(undefined);
      const built = build(deleteRecord);
      const { service } = built as { service: any };
      service.clusterRepository.findOne.mockResolvedValue({
        id: 'cluster-1',
        kubeconfigEncrypted: 'enc',
        masterIpAddress: '192.0.2.10',
      });
      const listRecords = jest.fn().mockResolvedValue(records);
      service.dnsProviderFactory.forZoneOrFail.mockReturnValue({
        deleteRecord,
        listRecords,
      });
      const { fanOutDeleteToReplicas } = service.dnsZoneReconciliationService;
      const run = () =>
        built.service.deleteEndpointResources('endpoint-1', {
          onlyOwnDns: true,
        });
      const gone = () => deleteRecord.mock.calls.map(([, id]) => id);
      return { ...built, run, gone, listRecords, fanOutDeleteToReplicas };
    };

    it.each([
      ['its own value', [ours], ['ours']],
      ['one that says it made it', [labelled], ['labelled']],
      ['only its own of two', [ours, theirs], ['ours']],
      ['nothing when none is there', [], []],
    ])('removes %s', async (_what, records, removed) => {
      const { run, gone, fanOutDeleteToReplicas, appEndpoints } =
        withRecords(records);
      await run();
      expect(gone()).toEqual(removed);
      const only = fanOutDeleteToReplicas.mock.calls[0][3];
      expect([only(ours), only(theirs)]).toEqual([true, false]);
      expect(appEndpoints.clearDnsRecord).toHaveBeenCalled();
    });

    it('touches neither the zone nor its copies once the name leads elsewhere', async () => {
      const { run, gone, fanOutDeleteToReplicas } = withRecords([theirs]);
      await run();
      expect(gone()).toEqual([]);
      expect(fanOutDeleteToReplicas).not.toHaveBeenCalled();
    });

    it('fails when the zone cannot be read, and keeps the handle', async () => {
      const { run, listRecords, appEndpoints } = withRecords([]);
      listRecords.mockRejectedValue(new Error('provider down'));
      await expect(run()).rejects.toThrow('provider down');
      expect(appEndpoints.clearDnsRecord).not.toHaveBeenCalled();
    });

    it('still removes every value for anybody else', async () => {
      const { service, gone, fanOutDeleteToReplicas } = withRecords([
        ours,
        theirs,
      ]);
      await service.deleteEndpointResources('endpoint-1');
      expect(gone()).toEqual(['ours', 'theirs']);
      expect(fanOutDeleteToReplicas.mock.calls[0]).toHaveLength(3);
    });
  });

  /**
   * The application's Service and the endpoint's Service can be the same name —
   * that is the whole of the bug. Removing one gateway route used to delete it,
   * and the application went off the air with its Ingress still standing.
   */
  it('keeps a Service this endpoint did not create', async () => {
    const { service, k8s } = build(jest.fn().mockResolvedValue(undefined), {
      'managed-by': 'flui-cloud',
      'app.kubernetes.io/managed-by': 'flui-cloud',
      'flui-app-id': 'app-1',
    });

    await service.deleteEndpointResources('endpoint-1');

    expect(deletedServices(k8s)).toHaveLength(0);
  });

  it('keeps a Service another endpoint created', async () => {
    const { service, k8s } = build(jest.fn().mockResolvedValue(undefined), {
      'managed-by': 'flui-cloud',
      'flui-endpoint-id': 'endpoint-2',
    });

    await service.deleteEndpointResources('endpoint-1');

    expect(deletedServices(k8s)).toHaveLength(0);
  });

  it('deletes the Service it created itself', async () => {
    const { service, k8s } = build(jest.fn().mockResolvedValue(undefined), {
      'managed-by': 'flui-cloud',
      'flui-endpoint-id': 'endpoint-1',
    });

    await service.deleteEndpointResources('endpoint-1');

    expect(deletedServices(k8s)).toEqual([
      ['kubeconfig', 'Service', 'guest-svc', 'user-guest-abc123'],
    ]);
  });
});

/**
 * A per-app A record for a name a zone wildcard already answers for is the same
 * answer, published the slow way: a brand-new name takes about a minute to
 * become resolvable, and that minute lands on the screen with the link to the
 * application on it.
 */
describe('AppEndpointReconciliationService.reconcileDnsRecord', () => {
  const ZONE_ID = 'zone-1';
  const IP = '109.123.252.6';

  const wildcard = (value = IP): DnsRecordInfo => ({
    recordId: 'wildcard-record',
    zoneId: ZONE_ID,
    type: DnsRecordType.A,
    name: '*.control-cluster',
    value,
    ttl: 300,
  });

  function build(records: DnsRecordInfo[]) {
    const writeRecord = jest
      .fn()
      .mockImplementation(async (c: { values: string[] }) =>
        c.values.map((value) => ({ ...c, value, recordId: 'new-record' })),
      );
    const dnsProvider = {
      getRecord: jest.fn().mockResolvedValue(null),
      listRecords: jest.fn().mockResolvedValue(records),
      setRecordValues: writeRecord,
    };
    const service = new AppEndpointReconciliationService(
      null as never,
      null as never,
      null as never,
      { forZoneOrFail: () => dnsProvider } as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      { fanOutRecordToReplicas: jest.fn() } as never,
      null as never,
      { exists: jest.fn().mockResolvedValue(false) } as never,
      null as never,
    );
    return { service, writeRecord };
  }

  const reconcile = (
    service: AppEndpointReconciliationService,
    fqdn = 'demo-app.control-cluster.dawit.blog',
  ) =>
    (
      service as unknown as {
        reconcileDnsRecord: (...a: unknown[]) => Promise<DnsRecordInfo>;
      }
    ).reconcileDnsRecord(
      { id: 'ep-1', fqdn, dnsRecordId: null, dnsRecordType: 'A' },
      {
        dnsZone: {
          providerZoneId: ZONE_ID,
          zoneName: 'dawit.blog',
          dnsProvider: 'hetzner',
          recordTtlSeconds: 300,
        },
      },
      { id: 'cluster-1', masterIpAddress: IP },
    );

  it('writes no per-app record when the zone wildcard already answers', async () => {
    const { service, writeRecord } = build([wildcard()]);

    const result = await reconcile(service);

    expect(writeRecord).not.toHaveBeenCalled();
    expect(result.value).toBe(IP);
  });

  /**
   * Teardown deletes what an endpoint owns. Handing back the wildcard's id
   * would have the first tenancy to expire delete the record every other
   * tenancy is resolving through.
   */
  it('does not claim the wildcard as the endpoint’s own record', async () => {
    const { service } = build([wildcard()]);

    const result = await reconcile(service);

    expect(result.recordId).toBe('');
  });

  it('still writes a record when the wildcard points somewhere else', async () => {
    const { service, writeRecord } = build([wildcard('203.0.113.9')]);

    await reconcile(service);

    expect(writeRecord).toHaveBeenCalled();
  });

  // `*.control-cluster` answers for `app.control-cluster`, never for
  /**
   * The measurement the sandbox subdomain rests on, and the reason it needed no
   * new code here: applications under `demo` sit one label under it, exactly as
   * applications sit one label under the cluster name, so `*.demo` is found by
   * the same search. Hundreds of guests, not one per-application record.
   */
  it('finds the sandbox subdomain wildcard for a name under it', async () => {
    const { service, writeRecord } = build([{ ...wildcard(), name: '*.demo' }]);

    const result = await reconcile(service, 'it-tools.demo.dawit.blog');

    expect(writeRecord).not.toHaveBeenCalled();
    expect(result.name).toBe('*.demo');
  });

  // `a.b.control-cluster` — one label, which is all a DNS wildcard matches.
  it('does not treat a wildcard as covering a name two labels deep', async () => {
    const { service, writeRecord } = build([wildcard()]);

    await reconcile(service, 'app.team.control-cluster.dawit.blog');

    expect(writeRecord).toHaveBeenCalled();
  });

  // A wildcard answers for names *under* the zone, never for the zone itself.
  it('does not treat a root wildcard as covering the zone apex', async () => {
    const { service, writeRecord } = build([{ ...wildcard(), name: '*' }]);

    await reconcile(service, 'dawit.blog');

    expect(writeRecord).toHaveBeenCalled();
  });

  it('writes a record when the zone has no wildcard at all', async () => {
    const { service, writeRecord } = build([]);

    await reconcile(service);

    expect(writeRecord).toHaveBeenCalled();
  });
});

/**
 * The message an endpoint carries is this run's finding, not a property of the
 * row. Live, an endpoint read `valid` and `IN_SYNC` with a wildcard bound while
 * still saying "has no ready wildcard ClusterIssuer. Configure the DNS-01
 * issuer" — telling the operator to set up what was already set up. The cause
 * was `certMessage ?? undefined` at the call that completes the reconcile:
 * `undefined` means "say nothing about it", which preserves the old text.
 */
describe('AppEndpointReconciliationService.reconcile, the message it leaves behind', () => {
  function build(certBindingFailure: string | null) {
    const service = Object.create(
      AppEndpointReconciliationService.prototype,
    ) as AppEndpointReconciliationService;
    const r = service as unknown as Record<string, unknown>;
    const completed: unknown[][] = [];

    r.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    r.appEndpointService = {
      getEndpoint: jest.fn(async () => ({
        id: 'ep-1',
        clusterId: 'c-1',
        fqdn: 'app.example.com',
        // Skips DNS record management, which needs a provider.
        hostnameMode: 'ip',
        certificateRequired: true,
        // Shared binding, so the per-host gate is not consulted.
        wildcardCertificateId: 'wc-1',
      })),
      updateReconciliationStatus: jest.fn(async () => undefined),
      markReconciliationComplete: jest.fn(async (...args: unknown[]) => {
        completed.push(args);
      }),
    };
    r.isReconcileInFlight = jest.fn(() => false);
    r.getCluster = jest.fn(async () => ({ id: 'c-1' }));
    r.bindSharedCertificate = jest.fn(async () => certBindingFailure);
    r.reconcileService = jest.fn(async () => undefined);
    r.reconcileIngress = jest.fn(async () => undefined);
    r.resolveCertProvider = jest.fn(() => undefined);
    r.resolveWildcardEndpointStatus = jest.fn(async () => 'valid');
    r.emitEndpointCertStatus = jest.fn();

    return { service, completed };
  }

  it('withdraws the previous finding when this run has none', async () => {
    const h = build(null);

    await h.service.reconcile('ep-1');

    // Position 4 is certificateMessage. `undefined` here is what let the stale
    // text survive; `null` is what clears it.
    expect(h.completed[0][4]).toBeNull();
  });

  it('still reports a failure this run did find', async () => {
    const h = build('no ready wildcard ClusterIssuer');

    await h.service.reconcile('ep-1');

    expect(h.completed[0][4]).toBe('no ready wildcard ClusterIssuer');
  });
});

describe('AppEndpointReconciliationService, a test address inside a private network', () => {
  const providerFor = (fqdn: string) =>
    (
      Object.create(AppEndpointReconciliationService.prototype) as {
        resolveCertProvider(endpoint: unknown): unknown;
      }
    ).resolveCertProvider({ fqdn, certificateRequired: true });

  it('asks no authority for a certificate it could never check', () => {
    expect(providerFor('umami.10-77-0-50.nip.io')).toBeUndefined();
    expect(providerFor('umami.162-55-157-62.nip.io')).toBe('lets_encrypt');
  });

  it('withdraws the promise of one, which would hold the address back', async () => {
    const statusFor = (fqdn: string) =>
      (
        Object.create(AppEndpointReconciliationService.prototype) as {
          resolveReconciledCertStatus(
            endpoint: unknown,
            facts: unknown,
          ): Promise<unknown>;
        }
      ).resolveReconciledCertStatus(
        { fqdn, certificateRequired: true, certificateStatus: 'pending' },
        { usesWildcardBinding: false, usesSanBinding: false },
      );
    expect(await statusFor('umami.10-77-0-50.nip.io')).toBeNull();
    expect(await statusFor('umami.162-55-157-62.nip.io')).toBeUndefined();
  });
});
