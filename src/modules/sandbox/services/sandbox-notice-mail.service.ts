import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MailSendService } from '../../mail/services/mail-send.service';

function day(at: Date): string {
  return at.toISOString().slice(0, 10);
}

const TRIAL_ONLY =
  'It is for trying things out: use test data, nothing sensitive. There are no ' +
  'backups and no guarantee that it stays up, and everything in it is deleted ' +
  'when the trial ends.';

/**
 * What a demo guest is mailed: their applications are about to go, a space
 * they waited for is theirs, and where their trial stands. Reported rather
 * than thrown: failing to mail must never stop the sweep that sends it.
 */
@Injectable()
export class SandboxNoticeMailService {
  private readonly logger = new Logger(SandboxNoticeMailService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly sender: MailSendService,
  ) {}

  async expiryWarning(input: {
    to: string;
    apps: string[];
    hoursLeft: number;
    dashboardUrl: string;
  }): Promise<boolean> {
    const window =
      input.hoursLeft <= 1
        ? 'less than an hour'
        : `about ${Math.round(input.hoursLeft)} hours`;
    return this.send(
      input.to,
      'Your demo applications are about to be removed',
      `${input.apps.join(', ')} will be removed in ${window}.\n\n` +
        `To keep them longer, open your space and press "Keep my apps", or ` +
        `deploy something:\n\n${input.dashboardUrl}\n\n` +
        `If you are done with them, there is nothing to do.\n`,
    );
  }

  async waitlistOffer(input: {
    to: string;
    hours: number;
    dashboardUrl: string;
  }): Promise<boolean> {
    return this.send(
      input.to,
      'A demo space is free for you',
      `A space in the demo is free and kept for you for ${input.hours} hours. ` +
        `Deploy something to take it:\n\n${input.dashboardUrl}\n\n` +
        `After that it goes to the next person waiting.\n`,
    );
  }

  async trialInvitation(input: {
    to: string;
    days: number;
    validUntil: Date;
    dashboardUrl: string;
  }): Promise<boolean> {
    return this.send(
      input.to,
      `You are invited to try Flui for ${input.days} days`,
      `You have a ${input.days}-day trial of Flui. Open this link and sign in ` +
        `with GitHub, Google or a password. Any account works, also one with ` +
        `another address: the link ties the trial to the account you sign in ` +
        `with, and to that one only.\n\n` +
        `${input.dashboardUrl}\n\n` +
        `Deploy your first application by ${day(input.validUntil)}: after that ` +
        `the invitation expires and the space goes to somebody else. The ` +
        `${input.days} days start with that first deploy, not before.\n\n` +
        `${TRIAL_ONLY}\n`,
    );
  }

  async trialWaiting(input: { to: string }): Promise<boolean> {
    return this.send(
      input.to,
      'You are on the waiting list to try Flui',
      `Every trial space is in use right now. You are on the waiting list, and ` +
        `an invitation will arrive at this address when a space is free. There ` +
        `is nothing else to do.\n\n` +
        `If this was not you, ignore this message: nothing happens without ` +
        `opening the invitation.\n`,
    );
  }

  async trialReminder(input: {
    to: string;
    daysLeft: number;
    endsAt: Date;
    graceDays: number;
    dashboardUrl: string;
  }): Promise<boolean> {
    const left = input.daysLeft === 1 ? 'one day' : `${input.daysLeft} days`;
    const then =
      input.graceDays > 0
        ? `Your applications are then stopped, and kept for ` +
          `${input.graceDays} more days so you can read them, download their ` +
          `databases and copy their settings.`
        : `Your applications, their data and your account are deleted then. ` +
          `Before that day, download their databases and copy their settings.`;
    return this.send(
      input.to,
      `Your Flui trial ends in ${left}`,
      `Your trial ends on ${day(input.endsAt)}. ${then}\n\n` +
        `${input.dashboardUrl}\n\n` +
        `To keep running them, install Flui on your own server ` +
        `(https://flui.cloud), or ask the team that runs this demo for more ` +
        `time.\n`,
    );
  }

  /** `keptUntil` is null when nothing is kept after the end. */
  async trialEnded(input: {
    to: string;
    keptUntil: Date | null;
    dashboardUrl: string;
  }): Promise<boolean> {
    const what = input.keptUntil
      ? `Your trial has ended and your applications are stopped. They stay ` +
        `until ${day(input.keptUntil)}: until then you can sign in, read them, ` +
        `download their databases and copy their settings. After that date ` +
        `they are deleted, with your account.\n\n${input.dashboardUrl}`
      : `Your trial has ended. Your applications, their data and your account ` +
        `are being deleted.`;
    return this.send(
      input.to,
      'Your Flui trial has ended',
      `${what}\n\n` +
        `Your source code stays in your own repository. To keep going, install ` +
        `Flui on your own server (https://flui.cloud).\n`,
    );
  }

  private async send(
    to: string,
    subject: string,
    text: string,
  ): Promise<boolean> {
    const from = this.config.get<string>('MAIL_FROM');
    if (!from) return false;
    const product = this.config.get<string>('MAIL_FROM_NAME') ?? 'Flui';
    try {
      await this.sender.send({
        from: { email: from, name: product },
        to: [{ email: to }],
        subject,
        text,
        scope: 'transactional',
      });
      return true;
    } catch (error) {
      this.logger.warn(
        `Could not mail a demo notice: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }
}
