jest.mock('../../mail/services/mail-send.service', () => ({
  MailSendService: class MailSendService {},
}));

import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AlertsWebhookService } from './alerts-webhook.service';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationTrafficService } from '../../observability/services/application-traffic.service';
import { AlertEventsService } from '../../observability/services/alert-events.service';
import { AlertRoutingService } from '../../observability/services/alert-routing.service';
import { MovingCopiesService, MoveWindow } from './moving-copies.service';
import { ExpectedAlertsService } from './expected-alerts.service';
import { ClusterNodeEntity } from '../../infrastructure/clusters/entities/cluster-node.entity';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';

const TOKEN = 't';
const STARTED = new Date('2026-12-14T12:34:00Z');

/**
 * A move's destination database, kept in step before its promotion, emailed
 * its owner "is down", and its pooler's alert reached the administrators
 * instead of the owner.
 */
describe('alerts about a pooler and about a copy a move is building', () => {
  const make = async (
    windows: MoveWindow[] | Error = [],
    status: ClusterStatus | Error = ClusterStatus.READY,
  ) => {
    const routed = jest.fn().mockResolvedValue(undefined);
    const record = jest.fn(async (incoming: any[]) =>
      incoming.map((a) => ({
        kind: a.status === 'resolved' ? 'resolved' : 'fired',
        event: { ...a, id: 'e1' },
      })),
    );
    const find = jest.fn().mockResolvedValue([
      {
        id: 'db-dst',
        slug: 'postgresql-449655-b0j3au',
        k8sNamespace: 'p-personal',
        userId: 'owner-1',
      },
    ]);
    const windowsFor = jest.fn(async () => {
      if (windows instanceof Error) throw windows;
      return windows;
    });
    const clusters = jest.fn(async () => {
      if (status instanceof Error) throw status;
      return [{ id: 'sbx', status }];
    });
    const module = await Test.createTestingModule({
      providers: [
        AlertsWebhookService,
        { provide: ConfigService, useValue: { get: () => TOKEN } },
        {
          provide: getRepositoryToken(ApplicationEntity),
          useValue: { find, findOne: jest.fn() },
        },
        {
          provide: ApplicationTrafficService,
          useValue: new ApplicationTrafficService({} as never),
        },
        { provide: AlertEventsService, useValue: { record } },
        { provide: AlertRoutingService, useValue: { deliver: routed } },
        { provide: MovingCopiesService, useValue: { windowsFor } },
        ExpectedAlertsService,
        {
          provide: getRepositoryToken(ClusterEntity),
          useValue: { find: clusters },
        },
        { provide: getRepositoryToken(ClusterNodeEntity), useValue: {} },
      ],
    }).compile();
    return { service: module.get(AlertsWebhookService), routed, record };
  };

  const alert = (name: string, status = 'firing') => ({
    status,
    alerts: [
      {
        status,
        labels: {
          flui_kind: 'application',
          alertname: 'FluiAppDown',
          severity: 'critical',
          namespace: 'p-personal',
          cluster_id: 'sbx',
          label_app_kubernetes_io_name: name,
        },
        annotations: { summary: `Application ${name} is down` },
        fingerprint: 'fp',
        startsAt: STARTED.toISOString(),
      },
    ],
  });

  it("gives a pooler's alert to the owner of its database", async () => {
    const { service, routed, record } = await make();
    await service.handle(
      { header: TOKEN },
      alert('postgresql-449655-b0j3au-pooler') as any,
    );
    expect(record.mock.calls[0][0][0]).toMatchObject({
      applicationId: 'db-dst',
    });
    expect(routed.mock.calls[0][2]).toEqual({ ownerUserId: 'owner-1' });
  });

  it('does not take a pooler from another namespace for the database', async () => {
    const { service, record } = await make();
    const other = alert('postgresql-449655-b0j3au-pooler');
    other.alerts[0].labels.namespace = 'p-someone-else';
    await service.handle({ header: TOKEN }, other as any);
    expect(record.mock.calls[0][0][0].applicationId).toBeNull();
  });

  const building: MoveWindow = {
    appId: 'db-dst',
    from: new Date('2026-12-14T12:27:48Z'),
    until: null,
  };

  it('tells nobody while the move is still building the copy', async () => {
    const { service, routed, record } = await make([building]);
    await service.handle(
      { header: TOKEN },
      alert('postgresql-449655-b0j3au') as any,
    );
    expect(record).toHaveBeenCalled();
    expect(routed).not.toHaveBeenCalled();
  });

  it('holds its recovery too, once the copy has taken over', async () => {
    const promoted = { ...building, until: new Date('2026-12-14T12:43:58Z') };
    const { service, routed } = await make([promoted]);
    await service.handle(
      { header: TOKEN },
      alert('postgresql-449655-b0j3au', 'resolved') as any,
    );
    expect(routed).not.toHaveBeenCalled();
  });

  it('announces an alert that started after the copy took over', async () => {
    const promoted = { ...building, until: new Date('2026-12-14T12:30:00Z') };
    const { service, routed } = await make([promoted]);
    await service.handle(
      { header: TOKEN },
      alert('postgresql-449655-b0j3au') as any,
    );
    expect(routed).toHaveBeenCalledTimes(1);
  });

  it('announces as usual when the moves cannot be read', async () => {
    const { service, routed } = await make(new Error('db down'));
    await service.handle(
      { header: TOKEN },
      alert('postgresql-449655-b0j3au') as any,
    );
    expect(routed).toHaveBeenCalledTimes(1);
  });

  it.each([ClusterStatus.DELETING, ClusterStatus.DELETED])(
    'keeps it and tells nobody when its cluster is %s',
    async (status) => {
      const { service, routed, record } = await make([], status);
      await service.handle(
        { header: TOKEN },
        alert('postgresql-449655-b0j3au') as any,
      );
      expect(record).toHaveBeenCalled();
      expect(routed).not.toHaveBeenCalled();
    },
  );

  it('announces as usual when the cluster cannot be read', async () => {
    const { service, routed } = await make([], new Error('db down'));
    await service.handle(
      { header: TOKEN },
      alert('postgresql-449655-b0j3au') as any,
    );
    expect(routed).toHaveBeenCalledTimes(1);
  });
});
