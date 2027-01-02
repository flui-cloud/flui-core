import { BadRequestException } from '@nestjs/common';
import type { MailConnectionConfig } from '../entities/mail-connection.entity';
import {
  MailNotConfiguredError,
  describeError,
} from '../utils/mail-error.util';
import { NodemailerTransport, SmtpRelaySettings } from './nodemailer-transport';

const SUBMISSION_PORT = 587;

export function relayOf(
  { host, port, username, secure }: MailConnectionConfig,
  password: string,
): SmtpRelaySettings {
  if (!host) {
    throw new MailNotConfiguredError('The SMTP connection has no relay host.');
  }
  return {
    host,
    port: port ?? SUBMISSION_PORT,
    password,
    ...(username ? { username } : {}),
    ...(secure === undefined ? {} : { secure }),
  };
}

/** Signs in to the relay, so that one that cannot send never becomes the sender. */
export async function assertRelayWorks(relay: SmtpRelaySettings) {
  try {
    await new NodemailerTransport(relay).verify();
  } catch (error) {
    throw new BadRequestException(whyNot(relay, error));
  }
}

function whyNot({ host, port }: SmtpRelaySettings, error: unknown): string {
  const { code } = error as { code?: string };
  const said = describeError(error).trim();
  const at = `${host}:${port}`;
  if (code === 'EAUTH') {
    return `${at} did not accept this username and password: ${said}`;
  }
  if (/STARTTLS/i.test(said)) {
    return `${at} does not offer an encrypted connection, so Flui did not send it the password. Use the port its provider gives for TLS.`;
  }
  const refused = `Flui could not reach the mail server at ${at}: ${said}.`;
  return [25, 465].includes(port)
    ? `${refused} Many cloud providers block ports 25 and 465: try 587.`
    : refused;
}
