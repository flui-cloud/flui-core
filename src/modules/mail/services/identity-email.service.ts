import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { MailSendService } from './mail-send.service';
import {
  IdentityEmailSetupService,
  IdentitySender,
} from './identity-email-setup.service';
import { IdentityEmailReason } from '../entities/identity-email-provider.entity';
import {
  IdentityEmailDedupeService,
  identityBodyHash,
} from './identity-email-dedupe.service';
import {
  IdentityEmailPayloadError,
  parseIdentityEmail,
} from '../utils/identity-email-message.util';
import { verifyIdentitySignature } from '../utils/identity-email-signature.util';
import { describeError } from '../utils/mail-error.util';
import {
  IdentityEmailLimit,
  IdentityEmailLimits,
  IdentityEmailLimitService,
  identityEmailLimits,
  identityRecipientHash,
} from './identity-email-limit.service';

export const IDENTITY_MAIL_CATEGORY = 'identity';

/** The category an identity install's mail is recorded under, so its deliveries can be told apart. */
export function identityMailCategory(installId: string | null): string {
  return installId
    ? `${IDENTITY_MAIL_CATEGORY}:${installId}`
    : IDENTITY_MAIL_CATEGORY;
}

/**
 * Which identity server a message comes from: the system one (installId null)
 * or an identity install, each with its own key, sender name, ceilings and
 * delivery record.
 */
export interface IdentityMailSource {
  installId: string | null;
  limits(): IdentityEmailLimits;
  signingKey(): Promise<string | null>;
  sender(): Promise<IdentitySender | { reason: IdentityEmailReason }>;
  recordDelivery(): Promise<void>;
  recordFailure(message: string, reason?: IdentityEmailReason): Promise<void>;
}

export type IdentityEmailReceipt =
  | { sent: true; provider: string; messageId: string | null }
  | { sent: false; duplicate: true }
  | { sent: false; limited: IdentityEmailLimit };

/**
 * One message from the identity provider, verified and sent through the
 * transactional sender. Anything short of a send answers non-2xx, so the
 * identity provider records the failure and retries — except a message over
 * a ceiling, which answers 2xx unsent: a retry would only be refused again.
 * Bodies carry sign-in codes, so nothing from the message is logged.
 */
@Injectable()
export class IdentityEmailService {
  private readonly logger = new Logger(IdentityEmailService.name);

  constructor(
    private readonly setup: IdentityEmailSetupService,
    private readonly sender: MailSendService,
    private readonly dedupe: IdentityEmailDedupeService,
    private readonly limits: IdentityEmailLimitService,
  ) {}

  private async overCeiling(
    source: IdentityMailSource,
    recipient: string,
    eventType: string | undefined,
    now: number,
  ): Promise<IdentityEmailLimit | null> {
    const limited = await this.limits.reached(
      recipient,
      new Date(now),
      source.limits(),
      source.installId,
    );
    if (limited) {
      const who =
        limited === 'recipient' ? 'this address' : 'the identity provider';
      this.logger.warn(
        `[mail] identity email ${eventType ?? 'message'} not sent: ${who} reached its ceiling`,
      );
    }
    return limited;
  }

  /** A message from the system identity provider. */
  async receive(
    signature: string | undefined,
    raw: string | Buffer,
    body: unknown,
    now: number = Date.now(),
  ): Promise<IdentityEmailReceipt> {
    const key = await this.setup.signingKey();
    if (!key) {
      throw new ServiceUnavailableException(
        'Flui holds no signing key for the identity provider yet.',
      );
    }
    const verdict = verifyIdentitySignature(signature, raw, key, now);
    if (verdict !== 'valid') {
      this.logger.warn(`[mail] identity email refused: signature ${verdict}`);
      throw new UnauthorizedException(`Signature ${verdict}.`);
    }
    return this.deliver(this.systemSource(), key, raw, body, now);
  }

  /**
   * A message from an identity install. Whether the install is unknown, has
   * no key or the signature does not match, the answer is the same, so the
   * address says nothing about which installs exist.
   */
  async receiveFromInstall(
    source: IdentityMailSource,
    signature: string | undefined,
    raw: string | Buffer,
    body: unknown,
    now: number = Date.now(),
  ): Promise<IdentityEmailReceipt> {
    const key = await source.signingKey();
    if (!key || verifyIdentitySignature(signature, raw, key, now) !== 'valid') {
      this.logger.warn(`[mail] identity install email refused`);
      throw new UnauthorizedException('Refused.');
    }
    return this.deliver(source, key, raw, body, now);
  }

  private systemSource(): IdentityMailSource {
    return {
      installId: null,
      limits: () => identityEmailLimits(),
      signingKey: () => this.setup.signingKey(),
      sender: () => this.setup.sender(),
      recordDelivery: () => this.setup.recordDelivery(),
      recordFailure: (...failure) => this.setup.recordFailure(...failure),
    };
  }

  private async deliver(
    source: IdentityMailSource,
    key: string,
    raw: string | Buffer,
    body: unknown,
    now: number,
  ): Promise<IdentityEmailReceipt> {
    let message;
    try {
      message = parseIdentityEmail(body);
    } catch (error) {
      if (error instanceof IdentityEmailPayloadError) {
        await source.recordFailure(error.message);
        throw new BadRequestException(error.message);
      }
      throw error;
    }

    const from = await source.sender();
    if ('reason' in from) {
      await source.recordFailure(
        'No transactional sender is ready.',
        from.reason,
      );
      throw new ServiceUnavailableException(
        `Sign-in mail cannot be sent: ${from.reason}.`,
      );
    }

    const recipient = identityRecipientHash(message.to, key);
    const limited = await this.overCeiling(
      source,
      recipient,
      message.eventType,
      now,
    );
    if (limited) return { sent: false, limited };

    const hash = identityBodyHash(raw, key);
    const claim = await this.dedupe.claim(hash, new Date(now));
    if (claim === 'duplicate') {
      this.logger.log(
        `[mail] identity email ${message.eventType ?? 'message'} already sent, retry not sent again`,
      );
      return { sent: false, duplicate: true };
    }
    if (claim === 'in_flight') {
      throw new ConflictException(
        'This message is being sent right now. Try again shortly.',
      );
    }

    try {
      const result = await this.sender.send(
        {
          from: { email: from.email, name: from.name },
          to: [{ email: message.to }],
          subject: message.subject,
          text: message.text,
          html: message.html,
          scope: 'transactional',
          reference: identityMailCategory(source.installId),
        },
        undefined,
        { category: identityMailCategory(source.installId) },
      );
      await this.dedupe.sent(hash);
      await this.limits.record(recipient, new Date(now), source.installId);
      await source.recordDelivery();
      this.logger.log(
        `[mail] identity email ${message.eventType ?? 'message'} handed to ${result.provider}`,
      );
      return {
        sent: true,
        provider: result.provider,
        messageId: result.messageId,
      };
    } catch (error) {
      await this.dedupe.release(hash).catch(() => undefined);
      const detail =
        error instanceof HttpException ? error.message : describeError(error);
      await source.recordFailure(detail);
      this.logger.warn(`[mail] identity email not sent: ${detail}`);
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('Sign-in mail could not be sent.');
    }
  }
}
