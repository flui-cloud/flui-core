// The notifier imports the mail sender for its type, and one package in that
// chain is ESM. Same cut the mail module's own specs make.
jest.mock('../../mail/services/mail-send.service', () => ({
  MailSendService: class MailSendService {},
}));

import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AlertsWebhookService } from './alerts-webhook.service';
import { namedAfterApplication } from './alert-annotations.core';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationTrafficService } from '../../observability/services/application-traffic.service';
import { AlertEventsService } from '../../observability/services/alert-events.service';
import { AlertRoutingService } from '../../observability/services/alert-routing.service';
import { AlertmanagerWebhookDto } from '../dto/alertmanager-webhook.dto';
import { MovingCopiesService } from './moving-copies.service';
import { ExpectedAlertsService } from './expected-alerts.service';

const TOKEN = 'super-secret-token';

const routed = jest.fn().mockResolvedValue(undefined);

const payload = (
  labels: Record<string, string>,
  status = 'firing',
): AlertmanagerWebhookDto => ({
  status,
  alerts: [
    {
      status,
      labels,
      annotations: { summary: 'something happened' },
      fingerprint: 'fp-1',
      startsAt: '2026-07-18T10:00:00.000Z',
    },
  ],
});

describe('AlertsWebhookService', () => {
  let service: AlertsWebhookService;
  let findOne: jest.Mock;
  let find: jest.Mock;
  let configGet: jest.Mock;
  let record: jest.Mock;

  beforeEach(async () => {
    findOne = jest.fn().mockResolvedValue(null);
    find = jest.fn().mockResolvedValue([]);
    configGet = jest.fn().mockReturnValue(TOKEN);
    record = jest.fn().mockResolvedValue([]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AlertsWebhookService,
        { provide: ConfigService, useValue: { get: configGet } },
        {
          provide: getRepositoryToken(ApplicationEntity),
          useValue: { findOne, find },
        },
        // The real service is used deliberately: the traffic alert path must match the
        // exact id format the metrics carry, so a stub would hide a drift between them.
        {
          provide: ApplicationTrafficService,
          useValue: new ApplicationTrafficService({} as never),
        },
        { provide: AlertEventsService, useValue: { record } },
        { provide: AlertRoutingService, useValue: { deliver: routed } },
        {
          provide: MovingCopiesService,
          useValue: { windowsFor: jest.fn().mockResolvedValue([]) },
        },
        {
          provide: ExpectedAlertsService,
          useValue: { unexpected: async (raised: unknown[]) => raised },
        },
      ],
    }).compile();

    service = module.get(AlertsWebhookService);
  });

  describe('authentication', () => {
    it('fails closed when no token is configured', async () => {
      configGet.mockReturnValue(undefined);
      await expect(
        service.handle({ header: TOKEN }, payload({ flui_kind: 'node' })),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a wrong token', async () => {
      await expect(
        service.handle({ header: 'nope' }, payload({ flui_kind: 'node' })),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a missing token', async () => {
      await expect(
        service.handle({}, payload({ flui_kind: 'node' })),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('accepts the Flui header', async () => {
      const res = await service.handle(
        { header: TOKEN },
        payload({ flui_kind: 'node', instance: 'node-1:9100' }),
      );
      expect(res.received).toBe(true);
    });

    it('accepts a bearer token, which is all Alertmanager can send', async () => {
      const res = await service.handle(
        { authorization: `Bearer ${TOKEN}` },
        payload({ flui_kind: 'node', instance: 'node-1:9100' }),
      );
      expect(res.received).toBe(true);
    });

    it('ignores a non-bearer authorization scheme', async () => {
      await expect(
        service.handle(
          { authorization: `Basic ${TOKEN}` },
          payload({ flui_kind: 'node' }),
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('subject resolution', () => {
    it('resolves an application alert by slug and namespace', async () => {
      find.mockResolvedValue([
        { id: 'app-1', slug: 'vops-api-c9a2jp', k8sNamespace: 'default' },
      ]);

      const res = await service.handle(
        { header: TOKEN },
        payload({
          flui_kind: 'application',
          alertname: 'FluiAppDown',
          severity: 'critical',
          namespace: 'default',
          label_app_kubernetes_io_name: 'vops-api-c9a2jp',
        }),
      );

      expect(res.resolved).toBe(1);
      expect(record).toHaveBeenCalledWith([
        expect.objectContaining({
          applicationId: 'app-1',
          applicationSlug: 'vops-api-c9a2jp',
          namespace: 'default',
          alertname: 'FluiAppDown',
          severity: 'critical',
          status: 'firing',
        }),
      ]);
    });

    it('resolves a database alert from the workload name when the app label is missing', async () => {
      find.mockResolvedValue([
        {
          id: 'db-1',
          slug: 'postgresql-c653b7-qsx6du',
          k8sNamespace: 'user-a',
        },
      ]);

      const res = await service.handle(
        { header: TOKEN },
        payload({
          flui_kind: 'application',
          alertname: 'FluiAppDown',
          severity: 'critical',
          namespace: 'user-a',
          statefulset: 'postgresql-c653b7-qsx6du',
        }),
      );

      expect(res.resolved).toBe(1);
      expect(record).toHaveBeenCalledWith([
        expect.objectContaining({ applicationId: 'db-1' }),
      ]);
    });

    // Subject resolution used to run one query per alert; a node going down fires one
    // alert per application on it, so the batch must resolve with a bounded number.
    it('resolves a whole batch without a query per alert', async () => {
      find.mockResolvedValue([
        { id: 'app-1', slug: 'api', k8sNamespace: 'default' },
        { id: 'app-2', slug: 'web', k8sNamespace: 'default' },
      ]);

      const alert = (slug: string) => ({
        status: 'firing',
        fingerprint: `fp-${slug}`,
        startsAt: '2026-07-18T10:00:00.000Z',
        labels: {
          flui_kind: 'application',
          alertname: 'FluiAppDown',
          severity: 'critical',
          namespace: 'default',
          label_app_kubernetes_io_name: slug,
        },
        annotations: {},
      });

      const res = await service.handle(
        { header: TOKEN },
        { status: 'firing', alerts: [alert('api'), alert('web')] },
      );

      expect(res.resolved).toBe(2);
      expect(find).toHaveBeenCalledTimes(1);
    });

    it('resolves a traffic alert by rebuilding the Traefik service id', async () => {
      find.mockResolvedValue([
        { id: 'other', slug: 'web', k8sNamespace: 'default', port: 80 },
        {
          id: 'app-1',
          slug: 'vops-api-c9a2jp',
          k8sNamespace: 'default',
          port: 7799,
        },
      ]);

      const res = await service.handle(
        { header: TOKEN },
        payload({
          flui_kind: 'traffic',
          alertname: 'FluiAppHighErrorRate',
          severity: 'critical',
          service: 'default-vops-api-c9a2jp-svc-7799@kubernetes',
        }),
      );

      expect(res.resolved).toBe(1);
    });

    it('resolves a traffic alert for a namespace containing dashes', async () => {
      // Parsing `<ns>-<slug>-svc-<port>` backwards is ambiguous here; constructing
      // forward is not, which is why resolution is done that way round.
      find.mockResolvedValue([
        { id: 'app-2', slug: 'api', k8sNamespace: 'user-dawit', port: 80 },
      ]);

      const res = await service.handle(
        { header: TOKEN },
        payload({
          flui_kind: 'traffic',
          service: 'user-dawit-api-svc-80@kubernetes',
        }),
      );

      expect(res.resolved).toBe(1);
    });

    it('does not resolve a traffic alert for a TCP app, which has no HTTP route', async () => {
      find.mockResolvedValue([
        {
          id: 'db',
          slug: 'pg',
          k8sNamespace: 'default',
          port: 5432,
          portProtocol: 'tcp',
        },
      ]);

      const res = await service.handle(
        { header: TOKEN },
        payload({
          flui_kind: 'traffic',
          service: 'default-pg-svc-5432@kubernetes',
        }),
      );

      expect(res.resolved).toBe(0);
    });

    it('accepts node alerts without touching the application tables', async () => {
      const res = await service.handle(
        { header: TOKEN },
        payload({
          flui_kind: 'node',
          alertname: 'FluiNodeDiskNearFull',
          instance: '10.0.0.4:9100',
        }),
      );

      expect(findOne).not.toHaveBeenCalled();
      expect(find).not.toHaveBeenCalled();
      expect(res.alerts).toBe(1);
      expect(res.resolved).toBe(0);
    });

    // A node alert owns no application: routing is told so, and decides who
    // hears about it instead of the webhook deciding nobody does.
    it('hands an ownerless alert to routing with no owner', async () => {
      routed.mockClear();
      record.mockResolvedValueOnce([
        {
          kind: 'fired',
          event: {
            id: 'e1',
            fingerprint: 'fp1',
            alertname: 'FluiNodeDown',
            severity: 'critical',
            applicationId: null,
            annotations: {},
            startsAt: new Date(),
          },
        },
      ]);

      await service.handle(
        { header: TOKEN },
        payload({
          flui_kind: 'node',
          alertname: 'FluiNodeDown',
          instance: '10.0.0.4:9100',
        }),
      );

      expect(routed).toHaveBeenCalledTimes(1);
      expect(routed.mock.calls[0][0]).toBe('fired');
      expect(routed.mock.calls[0][2]).toEqual({ ownerUserId: null });
    });

    it('hands an application alert to routing with its owner', async () => {
      routed.mockClear();
      find.mockResolvedValue([
        { id: 'app-1', slug: 'shop', k8sNamespace: 'user-a', userId: 'u-9' },
      ]);
      record.mockResolvedValueOnce([
        {
          kind: 'fired',
          event: {
            id: 'e2',
            fingerprint: 'fp2',
            alertname: 'FluiAppDown',
            severity: 'critical',
            applicationId: 'app-1',
            annotations: {},
            startsAt: new Date(),
          },
        },
      ]);

      await service.handle(
        { header: TOKEN },
        payload({
          flui_kind: 'application',
          alertname: 'FluiAppDown',
          namespace: 'user-a',
          label_app_kubernetes_io_name: 'shop',
        }),
      );

      expect(routed.mock.calls[0][2]).toEqual({ ownerUserId: 'u-9' });
    });

    it('answers Alertmanager without waiting for delivery', async () => {
      routed.mockClear();
      routed.mockReturnValueOnce(new Promise(() => undefined));
      record.mockResolvedValueOnce([
        {
          kind: 'fired',
          event: {
            id: 'e3',
            fingerprint: 'fp3',
            alertname: 'FluiNodeDown',
            severity: 'critical',
            applicationId: null,
            annotations: {},
            startsAt: new Date(),
          },
        },
      ]);

      await expect(
        service.handle({ header: TOKEN }, payload({ flui_kind: 'node' })),
      ).resolves.toEqual(expect.objectContaining({ received: true }));
    });

    it('accepts an unknown kind without failing the delivery', async () => {
      // A rejected webhook makes Alertmanager retry forever; an unrecognised alert
      // must be absorbed, not bounced.
      const res = await service.handle(
        { header: TOKEN },
        payload({ alertname: 'SomethingNew' }),
      );

      expect(res.received).toBe(true);
      expect(res.resolved).toBe(0);
    });

    it('counts only the alerts it could attribute', async () => {
      findOne.mockResolvedValue(null);
      const res = await service.handle(
        { header: TOKEN },
        {
          status: 'firing',
          alerts: [
            {
              status: 'firing',
              labels: {
                flui_kind: 'application',
                label_app_kubernetes_io_name: 'ghost',
                namespace: 'default',
              },
            },
            { status: 'firing', labels: { flui_kind: 'node', instance: 'n1' } },
          ],
        },
      );

      expect(res.alerts).toBe(2);
      expect(res.resolved).toBe(0);
    });
  });
});

describe('alert text named after the application', () => {
  it('replaces the edge route with the application it was matched to', () => {
    expect(
      namedAfterApplication(
        {
          summary: 'flui-system-flui-api-3000@kubernetes is slow',
          description: 'p95 above 2s',
        },
        'flui-system-flui-api-3000@kubernetes',
        'flui-api',
      ),
    ).toEqual({ summary: 'flui-api is slow', description: 'p95 above 2s' });
  });

  it('leaves the text alone when no application was found', () => {
    const annotations = { summary: 'x@kubernetes is slow' };
    expect(namedAfterApplication(annotations, 'x@kubernetes', undefined)).toBe(
      annotations,
    );
  });
});
