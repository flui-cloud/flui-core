import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { EmailChoicesService } from '../observability/emails/email-choices.service';
import { NotificationTopicsDto } from './dto/notification-topics.dto';
import { NotificationTopicEntity } from './notification-topic.entity';
import {
  NOTIFICATION_TOPICS,
  NotificationTopic,
  QUIET_TOPICS,
  TOPIC_IN_WORDS,
  isEmailTopic,
} from './notification-topics.core';
import { PushDeviceEntity } from './push-device.entity';

/** Which kinds of news reach a person's devices, whichever application they are about. */
@Injectable()
export class NotificationTopicsService {
  constructor(
    @InjectRepository(NotificationTopicEntity)
    private readonly topics: Repository<NotificationTopicEntity>,
    @InjectRepository(PushDeviceEntity)
    private readonly devices: Repository<PushDeviceEntity>,
    private readonly emails: EmailChoicesService,
  ) {}

  async of(user: AuthenticatedUser): Promise<NotificationTopicsDto> {
    const { userId } = user;
    const [mail, rows, everything, solved] = await Promise.all([
      this.emails.of(user),
      this.topics.find({ where: { userId } }),
      this.hearsEverything(userId),
      this.emails.solvedFor(userId),
    ]);
    const said = new Map(rows.map((row) => [row.topic, row.on]));
    const emailed = new Map(mail.topics.map((t) => [t.topic as string, t]));
    return {
      emailAvailable: mail.available,
      emailWarnings: mail.warnings,
      solved,
      topics: NOTIFICATION_TOPICS.filter(
        (topic) => !isEmailTopic(topic) || emailed.has(topic),
      ).map((topic) => ({
        topic,
        ...TOPIC_IN_WORDS[topic],
        devices:
          said.get(topic) ?? (QUIET_TOPICS.has(topic) ? everything : true),
        byEmail: emailed.get(topic)?.how,
        onlyWarnings: emailed.get(topic)?.onlyWarnings ?? false,
      })),
    };
  }

  async choose(
    user: AuthenticatedUser,
    topic: NotificationTopic,
    on: boolean,
  ): Promise<void> {
    const { userId } = user;
    if (on && !QUIET_TOPICS.has(topic)) {
      await this.topics.delete({ userId, topic });
      return;
    }
    if (
      isEmailTopic(topic) &&
      !(await this.emails.topicsFor(user)).includes(topic)
    ) {
      throw new NotFoundException('You are not told about that');
    }
    await this.topics.upsert({ userId, topic, on }, ['userId', 'topic']);
    if (topic === 'finished-work') {
      await this.devices.update({ userId }, { everything: on });
    }
  }

  /** What the person said about this kind of news; null when they said nothing. */
  async saidOf(
    userId: string,
    topic: NotificationTopic,
  ): Promise<boolean | null> {
    const row = await this.topics.findOne({ where: { userId, topic } });
    return row?.on ?? null;
  }

  /** What a browser that joins now hears: the same as the others of the person. */
  async hearsEverything(userId: string): Promise<boolean> {
    return (
      (await this.saidOf(userId, 'finished-work')) ??
      (await this.devices.existsBy({ userId, everything: true }))
    );
  }
}
