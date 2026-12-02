import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { guardedRequest } from '../../common/net/egress-guard';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { AuditService } from '../audit/audit.service';
import { StatusReportDestinationEntity } from './status-report-destination.entity';
import { StatusReportService } from './status-report.service';

export interface StatusReportDestinationView {
  sending: boolean;
  url: string | null;
  turnedOnBy: string | null;
  lastSentAt: string | null;
  lastOutcome: string | null;
}

const ROW = 'default';

/**
 * Sends the status report to a pilot centre, when the installation's owner
 * turns it on: off by default, to a destination they choose, with a token they
 * are given, and every send written to the audit log. The centre receives and
 * never reaches back: nothing here opens a way in.
 */
@Injectable()
export class StatusReportSenderService {
  private readonly logger = new Logger(StatusReportSenderService.name);

  constructor(
    @InjectRepository(StatusReportDestinationEntity)
    private readonly destinations: Repository<StatusReportDestinationEntity>,
    private readonly encryption: EncryptionService,
    private readonly reports: StatusReportService,
    private readonly audit: AuditService,
  ) {}

  async view(): Promise<StatusReportDestinationView> {
    const row = await this.destinations.findOne({ where: { id: ROW } });
    return {
      sending: !!row,
      url: row?.url ?? null,
      turnedOnBy: row?.turnedOnBy ?? null,
      lastSentAt: row?.lastSentAt?.toISOString() ?? null,
      lastOutcome: row?.lastOutcome ?? null,
    };
  }

  async turnOn(
    url: string,
    token: string,
    by: string | null,
  ): Promise<StatusReportDestinationView> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new BadRequestException('The destination must be a URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw new BadRequestException('The report goes out over https only.');
    }
    if (token.trim().length < 16) {
      throw new BadRequestException(
        'The token the centre gave you is at least 16 characters.',
      );
    }
    await this.destinations.save(
      this.destinations.create({
        id: ROW,
        url: parsed.toString(),
        encryptedToken: this.encryption.encrypt(token.trim()),
        turnedOnBy: by,
        lastSentAt: null,
        lastOutcome: null,
      }),
    );
    await this.send();
    return this.view();
  }

  async turnOff(): Promise<StatusReportDestinationView> {
    await this.destinations.delete({ id: ROW });
    return this.view();
  }

  @Cron(process.env.FLUI_STATUS_REPORT_SEND_CRON || '7 * * * *')
  async send(): Promise<void> {
    const row = await this.destinations.findOne({ where: { id: ROW } });
    if (!row) return;
    const report = await this.reports.report();
    let outcome = 'sent';
    try {
      await guardedRequest({
        url: row.url,
        method: 'POST',
        data: report,
        timeout: 15_000,
        headers: {
          authorization: `Bearer ${this.encryption.decrypt(row.encryptedToken)}`,
          'content-type': 'application/json',
        },
      });
    } catch (error) {
      outcome = `not delivered: ${(error as Error).message}`.slice(0, 500);
      this.logger.warn(`Status report to ${row.url} ${outcome}`);
    }
    row.lastSentAt = new Date();
    row.lastOutcome = outcome;
    await this.destinations.save(row);
    await this.audit
      .record({
        actorKind: 'platform',
        action: 'status report sent',
        target: { destination: new URL(row.url).host },
        outcome: outcome === 'sent' ? 'ok' : 'failed',
      })
      .catch(() => undefined);
  }
}
