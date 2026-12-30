import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import {
  LOGIN_ATTEMPTS_ALERT,
  NEW_ADDRESS_ALERT,
} from '../../security/node-access/node-access.core';
import { AlertDestinationEntity } from '../entities/alert-destination.entity';
import { AlertAudienceService } from '../services/alert-audience.service';
import { EmailChoicesDto } from './email-choices.dto';
import { EmailDailyEntity } from './email-daily.entity';
import { EmailMuteEntity } from './email-mute.entity';
import { EmailDigestEntity } from './email-digest.entity';
import {
  EMAIL_TOPICS,
  EMAIL_TOPIC_LABEL,
  EmailHow,
  EmailTopic,
} from './email-topics';
import {
  NotificationSettingEntity,
  SOLVED_BY_DEFAULT,
  SolvedNews,
} from './notification-setting.entity';

/** An alert of each kind, to ask who hears it. */
const HEARD_BY: Partial<Record<EmailTopic, string>> = {
  'sign-ins': NEW_ADDRESS_ALERT,
  'sign-in-attempts': LOGIN_ATTEMPTS_ALERT,
};

/** What each person is emailed about. Always the person's own to change. */
@Injectable()
export class EmailChoicesService {
  private readonly logger = new Logger(EmailChoicesService.name);

  constructor(
    private readonly config: ConfigService,
    @InjectRepository(EmailMuteEntity)
    private readonly mutes: Repository<EmailMuteEntity>,
    private readonly audience: AlertAudienceService,
    @InjectRepository(AlertDestinationEntity)
    private readonly destinations: Repository<AlertDestinationEntity>,
    @InjectRepository(EmailDigestEntity)
    private readonly waiting: Repository<EmailDigestEntity>,
    @InjectRepository(NotificationSettingEntity)
    private readonly settings: Repository<NotificationSettingEntity>,
    @InjectRepository(EmailDailyEntity)
    private readonly daily: Repository<EmailDailyEntity>,
  ) {}

  async of(user: AuthenticatedUser): Promise<EmailChoicesDto> {
    const mine = { where: { userId: user.userId } };
    const [never, daily, topics, warnings] = await Promise.all([
      this.mutes.find(mine),
      this.daily.find(mine),
      this.topicsFor(user),
      this.destinations.existsBy({
        kind: 'admins',
        enabled: true,
        minSeverity: 'warning',
      }),
    ]);
    const held = new Map<string, EmailHow>([
      ...daily.map(({ topic }): [string, EmailHow] => [topic, 'daily']),
      ...never.map(({ topic }): [string, EmailHow] => [topic, 'never']),
    ]);
    return {
      available: !!this.config.get<string>('MAIL_FROM'),
      warnings,
      topics: topics.map((topic) => ({
        topic,
        label: EMAIL_TOPIC_LABEL[topic],
        on: held.get(topic) !== 'never',
        how: held.get(topic) ?? 'now',
        onlyWarnings: topic === 'sign-in-attempts',
      })),
    };
  }

  async choose(
    user: AuthenticatedUser,
    topic: EmailTopic,
    how: EmailHow,
  ): Promise<void> {
    const { userId } = user;
    if (how === 'daily' && topic === 'weekly-report') {
      throw new BadRequestException('The weekly report is sent once a week');
    }
    if (how === 'never') await this.waiting.delete({ userId, topic });
    if (how !== 'now' && !(await this.topicsFor(user)).includes(topic)) {
      throw new NotFoundException('You are not emailed about that');
    }
    const row = { userId, topic };
    if (how === 'daily') await this.daily.upsert(row, ['userId', 'topic']);
    else await this.daily.delete(row);
    if (how === 'never') await this.mutes.upsert(row, ['userId', 'topic']);
    else await this.mutes.delete(row);
  }

  /**
   * Who of these people is not written to as it happens, and how instead.
   * Unreadable choices silence nobody: an alert too many beats one lost.
   */
  async heldBack(
    topic: EmailTopic,
    kind: 'fired' | 'resolved',
    people: string[],
  ): Promise<Map<string, EmailHow>> {
    try {
      const [daily, never, told] = await Promise.all([
        this.daily.find({ where: { topic } }),
        this.mutes.find({ where: { topic } }),
        kind === 'resolved'
          ? this.settings.find({
              where: { userId: In(people), solved: In(['email', 'same']) },
            })
          : [],
      ]);
      const wants = new Set(told.map((row) => row.userId));
      const quiet =
        kind === 'resolved' ? people.filter((id) => !wants.has(id)) : [];
      return new Map([
        ...daily.map((row): [string, EmailHow] => [row.userId, 'daily']),
        ...[...never.map((row) => row.userId), ...quiet].map(
          (id): [string, EmailHow] => [id, 'never'],
        ),
      ]);
    } catch (error) {
      this.logger.warn(
        `Email choices unreadable, emailing everyone: ${(error as Error).message}`,
      );
      return new Map();
    }
  }

  async solvedFor(userId: string): Promise<SolvedNews> {
    const row = await this.settings.findOne({ where: { userId } });
    return row?.solved ?? SOLVED_BY_DEFAULT;
  }

  async chooseSolved(userId: string, solved: SolvedNews): Promise<void> {
    await this.settings.upsert({ userId, solved }, ['userId']);
  }

  /** The kinds of news that reach this person at all. */
  async topicsFor(user: AuthenticatedUser): Promise<EmailTopic[]> {
    const heard = await Promise.all(
      EMAIL_TOPICS.map((topic) => this.hears(user, topic)),
    );
    return EMAIL_TOPICS.filter((_, i) => heard[i]);
  }

  private async hears(
    user: AuthenticatedUser,
    topic: EmailTopic,
  ): Promise<boolean> {
    if (topic === 'applications') return true;
    if (topic === 'weekly-report') return !!user.isAdmin;
    return this.audience.mayHear(user, HEARD_BY[topic] ?? '');
  }
}
