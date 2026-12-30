import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import {
  LOGIN_ATTEMPTS_ALERT,
  NEW_ADDRESS_ALERT,
} from '../../security/node-access/node-access.core';
import { AlertDestinationEntity } from '../entities/alert-destination.entity';
import { AlertAudienceService } from '../services/alert-audience.service';
import { EmailChoicesDto } from './email-choices.dto';
import { EmailMuteEntity } from './email-mute.entity';
import { EMAIL_TOPICS, EMAIL_TOPIC_LABEL, EmailTopic } from './email-topics';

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
  ) {}

  async of(user: AuthenticatedUser): Promise<EmailChoicesDto> {
    const [rows, topics, warnings] = await Promise.all([
      this.mutes.find({ where: { userId: user.userId } }),
      this.topicsFor(user),
      this.destinations.existsBy({
        kind: 'admins',
        enabled: true,
        minSeverity: 'warning',
      }),
    ]);
    const off = new Set(rows.map((row) => row.topic));
    return {
      available: !!this.config.get<string>('MAIL_FROM'),
      warnings,
      topics: topics.map((topic) => ({
        topic,
        label: EMAIL_TOPIC_LABEL[topic],
        on: !off.has(topic),
        onlyWarnings: topic === 'sign-in-attempts',
      })),
    };
  }

  async choose(
    user: AuthenticatedUser,
    topic: EmailTopic,
    on: boolean,
  ): Promise<void> {
    const { userId } = user;
    if (on) {
      await this.mutes.delete({ userId, topic });
      return;
    }
    if (!(await this.topicsFor(user)).includes(topic)) {
      throw new NotFoundException('You are not emailed about that');
    }
    await this.mutes.upsert({ userId, topic }, ['userId', 'topic']);
  }

  /** Unreadable choices silence nobody: an alert too many beats one lost. */
  async mutedBy(topic: EmailTopic): Promise<Set<string>> {
    try {
      const rows = await this.mutes.find({ where: { topic } });
      return new Set(rows.map((row) => row.userId));
    } catch (error) {
      this.logger.warn(
        `Email choices unreadable, emailing everyone: ${(error as Error).message}`,
      );
      return new Set();
    }
  }

  private async topicsFor(user: AuthenticatedUser): Promise<EmailTopic[]> {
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
