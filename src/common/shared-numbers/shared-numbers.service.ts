import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import Redis from 'ioredis';

const PREFIX = 'flui:numbers:';

/**
 * Small numbers every copy of the API must agree on, kept in Redis: a count
 * that grows on whichever copy served the request, a window of recent
 * samples. When Redis does not answer, reads come back empty and writes are
 * dropped with a warning: these describe the installation, they do not run it.
 */
@Injectable()
export class SharedNumbersService
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(SharedNumbersService.name);
  private client: Redis | null = null;

  /** Connected ahead of the first question, which a connection still opening would refuse. */
  onModuleInit(): void {
    this.connection();
  }

  private connection(): Redis {
    this.client ??= new Redis({
      host: process.env.REDIS_HOST || 'localhost',
      port: Number.parseInt(process.env.REDIS_PORT || '6379', 10),
      password: process.env.REDIS_PASSWORD,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    return this.client;
  }

  async increment(name: string): Promise<void> {
    await this.connection()
      .incr(PREFIX + name)
      .catch((e: Error) => this.warn(e));
  }

  async count(name: string): Promise<number> {
    const raw = await this.connection()
      .get(PREFIX + name)
      .catch((e: Error) => this.warn(e));
    return Number(raw ?? 0) || 0;
  }

  /** One value every copy reads, gone after `seconds` so a stale one is never believed. */
  async remember(name: string, value: number, seconds: number): Promise<void> {
    await this.connection()
      .set(PREFIX + name, String(value), 'EX', seconds)
      .catch((e: Error) => this.warn(e));
  }

  /** Null when it was never written, has aged out, or Redis did not answer. */
  async recall(name: string): Promise<number | null> {
    const raw = await this.connection()
      .get(PREFIX + name)
      .catch((e: Error) => this.warn(e));
    const value = raw ? Number(raw) : Number.NaN;
    return Number.isFinite(value) ? value : null;
  }

  /** Keeps the `keep` most recent samples. */
  async sample(name: string, value: number, keep: number): Promise<void> {
    await this.connection()
      .multi()
      .lpush(PREFIX + name, String(value))
      .ltrim(PREFIX + name, 0, keep - 1)
      .exec()
      .catch((e: Error) => this.warn(e));
  }

  async samples(name: string): Promise<number[]> {
    const raw = await this.connection()
      .lrange(PREFIX + name, 0, -1)
      .catch((e: Error) => this.warn(e));
    return (raw ?? []).map(Number).filter(Number.isFinite);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.client?.quit().catch(() => undefined);
  }

  private warn(error: Error): undefined {
    this.logger.warn(`Redis did not answer: ${error.message}`);
    return undefined;
  }
}
