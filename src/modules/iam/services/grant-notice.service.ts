import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, IsNull, LessThanOrEqual, Repository } from 'typeorm';
import { IamRoleBindingEntity } from '../entities/iam-role-binding.entity';
import { AccessRequestEntity } from '../entities/access-request.entity';
import { UserEntity } from '../../auth/entities/user.entity';
import { BUILTIN_ROLES, IamRole } from '../constants/iam-roles';
import {
  RenderedAccessMail,
  lengthOf,
  renderAccessRequestMail,
  renderGrantMail,
} from './access-mail.template';
import { requestLapsesAt } from '../utils/access-request-limits';
import { InboxBellService } from '../../inbox/inbox-bell.service';
import { formatUtc } from '../../mail/utils/notice-mail.layout';

const DAY_MS = 86_400_000;

export type GrantNoticeKind = 'granted' | 'expiring' | 'expired';

/**
 * Tells the people who run an installation about access that was lent for a
 * time: when it is lent, the day before it ends, and when it has ended. The
 * administrators and whoever lent it hear all three; the person who received
 * it hears that it is about to end.
 *
 * Never throws. A notice that cannot be delivered must not undo the grant, nor
 * stop the others from going out.
 */
@Injectable()
export class GrantNoticeService {
  private readonly logger = new Logger(GrantNoticeService.name);

  constructor(
    @InjectRepository(IamRoleBindingEntity)
    private readonly bindings: Repository<IamRoleBindingEntity>,
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
    private readonly config: ConfigService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  async granted(grant: IamRoleBindingEntity): Promise<void> {
    if (!grant.expiresAt) return;
    await this.announce('granted', grant);
  }

  /** One pass over the temporary grants. */
  async sweep(now = new Date()): Promise<void> {
    const soon = new Date(now.getTime() + DAY_MS);
    const ending = await this.bindings.find({
      where: {
        expiresAt: LessThanOrEqual(soon),
        expiringNoticeAt: IsNull(),
      },
    });
    for (const grant of ending) {
      if (!grant.expiresAt || grant.expiresAt <= now) continue;
      const claimed = await this.claim(
        { id: grant.id, expiringNoticeAt: IsNull() },
        { expiringNoticeAt: now },
      );
      if (!claimed) continue;
      const lent = grant.expiresAt.getTime() - grant.createdAt.getTime();
      if (lent > DAY_MS) await this.announce('expiring', grant);
    }

    const ended = await this.bindings.find({
      where: {
        expiresAt: LessThanOrEqual(now),
        expiredNoticeAt: IsNull(),
      },
    });
    for (const grant of ended) {
      const claimed = await this.claim(
        { id: grant.id, expiredNoticeAt: IsNull() },
        {
          expiredNoticeAt: now,
          expiringNoticeAt: grant.expiringNoticeAt ?? now,
        },
      );
      if (claimed) await this.announce('expired', grant);
    }
  }

  /**
   * Marks the notice as sent in the statement that checks nobody marked it
   * yet: of two copies of the API sweeping together, only one announces.
   */
  private async claim(
    where: FindOptionsWhere<IamRoleBindingEntity>,
    sent: Pick<
      Partial<IamRoleBindingEntity>,
      'expiringNoticeAt' | 'expiredNoticeAt'
    >,
  ): Promise<boolean> {
    const result = await this.bindings.update(where, sent);
    return (result.affected ?? 0) > 0;
  }

  private async announce(
    kind: GrantNoticeKind,
    grant: IamRoleBindingEntity,
  ): Promise<void> {
    try {
      const role = BUILTIN_ROLES[grant.role as IamRole]?.name ?? grant.role;
      const who = grant.principalRef;
      const until = grant.expiresAt ? formatUtc(grant.expiresAt) : '';
      const summary = sentenceFor(kind, role, who, until);

      const admins = await this.users.find({
        where: { isAdmin: true },
        select: { id: true, email: true },
      });
      const lender = grant.grantedBy
        ? await this.users.findOne({
            where: { email: grant.grantedBy },
            select: { id: true, email: true },
          })
        : null;
      const watchers = uniqueBy(
        [...admins, ...(lender ? [lender] : [])],
        (u) => u.id,
      );

      await this.ring(kind, grant, summary, watchers);

      const to = new Set(
        watchers.map((u) => u.email).filter((e): e is string => !!e),
      );
      if (kind === 'expiring' && grant.principalType === 'user') {
        to.add(grant.principalRef);
      }
      await this.mail(kind, grant, role, summary, [...to]);
    } catch (error) {
      this.logger.warn(
        `Access notice (${kind}) for grant ${grant.id} not delivered: ${(error as Error).message}`,
      );
    }
  }

  private ring(
    kind: GrantNoticeKind,
    grant: IamRoleBindingEntity,
    summary: string,
    to: Array<{ id: string }>,
  ): Promise<void> {
    return this.alert(to, {
      id: `access-grant:${grant.id}`,
      kind: kind === 'expired' ? 'resolved' : 'fired',
      title: 'Temporary access',
      severity: kind === 'granted' ? 'info' : 'warning',
      summary,
      notice: true,
      link: '/management/access/temporary',
    });
  }

  private mail(
    kind: GrantNoticeKind,
    grant: IamRoleBindingEntity,
    role: string,
    summary: string,
    to: string[],
  ): Promise<void> {
    return this.send(to, {
      ...renderGrantMail(kind, grant, {
        dashboardUrl: this.dashboardUrl(),
        role,
        summary,
        subject: subjectFor(kind, grant.principalRef),
      }),
      reference: `access-grant:${grant.id}:${kind}`,
    });
  }

  private dashboardUrl(): string | undefined {
    return (
      this.config.get<string>('FRONTEND_URL') ??
      this.config.get<string>('DASHBOARD_URL')
    );
  }

  /** Somebody asked to reach data: everyone who runs the installation hears of it. */
  async requested(request: AccessRequestEntity): Promise<void> {
    try {
      const summary = `${request.requesterEmail} asks to reach the data of ${request.scopeLabel} for ${lengthOf(request.durationMinutes)}: ${request.reason}`;
      const admins = await this.users.find({
        where: { isAdmin: true },
        select: { id: true, email: true },
      });
      await this.alert(admins, {
        id: `access-request:${request.id}`,
        kind: 'fired',
        title: 'Access request',
        severity: 'warning',
        summary,
        link: `/management/access/temporary?request=${request.id}`,
        linkLabel: 'Answer',
        startsAt: request.createdAt,
        waitsUntil: requestLapsesAt(request.createdAt),
        needs: [],
      });
      await this.send(
        admins.map((u) => u.email).filter((e): e is string => !!e),
        {
          ...renderAccessRequestMail(request, {
            dashboardUrl: this.dashboardUrl(),
            lapsesAt: requestLapsesAt(request.createdAt),
          }),
          reference: `access-request:${request.id}`,
        },
      );
    } catch (error) {
      this.logger.warn(
        `Access request notice for ${request.id} not delivered: ${(error as Error).message}`,
      );
    }
  }

  /** One answer closes the question for everyone it was put to, and tells whoever asked. */
  async answered(request: AccessRequestEntity): Promise<void> {
    try {
      const admins = await this.users.find({
        where: { isAdmin: true },
        select: { id: true },
      });
      const link = `/management/access/temporary?request=${request.id}`;
      const outcome = `The access ${request.requesterEmail} asked for on ${request.scopeLabel} was ${request.status}.`;
      await this.alert(admins, {
        id: `access-request:${request.id}`,
        kind: 'resolved',
        title: 'Access request',
        severity: 'info',
        summary: outcome,
        link,
        startsAt: request.createdAt,
        waitsUntil: requestLapsesAt(request.createdAt),
        needs: [],
      });
      if (request.status === 'withdrawn') return;
      const asker = await this.users.findOne({
        where: { email: request.requesterEmail },
        select: { id: true },
      });
      if (!asker) return;
      await this.alert([asker], {
        id: `access-answer:${request.id}`,
        kind: 'fired',
        title: `Access ${request.status}`,
        severity: 'info',
        summary: outcome,
        link,
        notice: true,
      });
    } catch (error) {
      this.logger.warn(
        `Answer to access request ${request.id} not told: ${(error as Error).message}`,
      );
    }
  }

  private async alert(
    to: Array<{ id: string }>,
    event: {
      id: string;
      kind: 'fired' | 'resolved';
      title: string;
      severity: 'info' | 'warning';
      summary: string;
      link: string;
      linkLabel?: string;
      notice?: boolean;
      startsAt?: Date;
      waitsUntil?: Date;
      needs?: string[];
    },
  ): Promise<void> {
    const bell = this.moduleRef?.get(InboxBellService, { strict: false });
    await bell?.ring(
      to.map((u) => u.id),
      { ...event, startsAt: event.startsAt ?? new Date() },
    );
  }

  private async send(
    to: string[],
    message: RenderedAccessMail & { reference: string },
  ): Promise<void> {
    const from = this.config.get<string>('MAIL_FROM');
    if (!from || to.length === 0) return;
    const { MailSendService } = await import(
      '../../mail/services/mail-send.service'
    );
    const sender = this.moduleRef?.get(MailSendService, { strict: false });
    if (!sender) return;
    await sender.send({
      from: {
        email: from,
        name: this.config.get<string>('MAIL_FROM_NAME') ?? 'Flui',
      },
      to: to.map((email) => ({ email })),
      ...message,
    });
  }
}

export function sentenceFor(
  kind: GrantNoticeKind,
  role: string,
  who: string,
  until: string,
): string {
  switch (kind) {
    case 'granted':
      return `${who} was given ${role} access until ${until}.`;
    case 'expiring':
      return `${who}'s ${role} access ends at ${until}.`;
    case 'expired':
      return `${who}'s ${role} access ended at ${until}.`;
  }
}

function subjectFor(kind: GrantNoticeKind, who: string): string {
  switch (kind) {
    case 'granted':
      return `Temporary access granted to ${who}`;
    case 'expiring':
      return `Temporary access for ${who} ends within a day`;
    case 'expired':
      return `Temporary access for ${who} has ended`;
  }
}

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const item of items) seen.set(key(item), item);
  return [...seen.values()];
}
