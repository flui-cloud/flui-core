import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { OidcBootstrapService } from '../../auth/services/oidc-bootstrap.service';
import { WebSessionService } from '../../auth/web-session/web-session.service';
import { OidcAccountClient } from '../../oidc/services/oidc-account.client';
import { statusOf } from '../../oidc/services/oidc-visitor-login.client';
import { AccountService } from '../account.service';

export const DEVICE_SETUP_EXPIRED_CODE = 'DEVICE_SETUP_EXPIRED';
export const DEVICE_NOT_ACCEPTED_CODE = 'DEVICE_NOT_ACCEPTED';
export const DEVICE_PAGE_MISSING_CODE = 'DEVICE_PAGE_MISSING';
export const DEVICE_SETUP_PATH = '/api/v1/device-setup';

interface Held {
  token: string;
  clientId: string;
  host: string;
  options: Record<string, unknown>;
  back: string;
}

/**
 * Adds the phone or computer in front of a person as the second step of their
 * sign-in. They sign in once more, which proves it is them and gives the one
 * token the provider takes this from; it stays here and is thrown away after.
 * A browser binds a device to the address it is asked at, so the asking happens
 * on a page at the sign-in address, where nobody is signed in to Flui: a value
 * good for one device, for ten minutes, says whose it is.
 */
@Injectable()
export class DeviceSetupService {
  private readonly logger = new Logger(DeviceSetupService.name);

  constructor(
    private readonly account: AccountService,
    private readonly client: OidcAccountClient,
    private readonly sessions: WebSessionService,
    private readonly bootstrap: OidcBootstrapService,
  ) {}

  async start(
    user: AuthenticatedUser,
    dashboard: string,
    browser: string,
    currentPassword: string,
  ): Promise<{ url: string }> {
    // Signing in again may go through a linked sign-in that asks nothing.
    await this.account.ownerWithPassword(user, currentPassword);
    const { issuer, clientId } = await this.bootstrap.getPublicOidcConfig();
    if (!issuer || !clientId) {
      throw new ServiceUnavailableException(
        'Sign-in is still being set up. Try again in a moment.',
      );
    }
    const address = issuer.replace(/\/+$/, '');
    if (await this.client.lacksPage(address + DEVICE_SETUP_PATH)) {
      throw new ServiceUnavailableException({
        code: DEVICE_PAGE_MISSING_CODE,
        message:
          'The sign-in address of this installation is not up to date yet. An administrator has to finish the update first.',
      });
    }
    return {
      url: await this.sessions.begin({
        issuer: address,
        clientId,
        redirectUri: `${dashboard}/auth/callback`,
        returnTo: '/account',
        browser,
        purpose: 'device',
        loginHint: user.email,
      }),
    };
  }

  /** The person is back from signing in again: where the device is added. */
  async confirm(
    user: AuthenticatedUser,
    dashboard: string,
    answer: { state: string; code: string; browser: string | null },
  ): Promise<{ url: string }> {
    const { sub, conn } = await this.account.ownerWithPassword(user);
    const { tokens, clientId, ...said } = await this.sessions.answer({
      ...answer,
      purpose: 'device',
    });
    const token = tokens.accessToken;
    if (said.sub !== sub) {
      await this.sessions.discard(clientId, token);
      throw new ForbiddenException(
        'You signed in with another account. Nothing was added.',
      );
    }
    const options = await this.account.provider('start adding a device', () =>
      this.client.startSecurityKey(token, conn.host),
    );
    const held: Held = {
      token,
      clientId,
      host: conn.host,
      options,
      back: `${dashboard}${said.returnTo}`,
    };
    const ticket = await this.sessions.hold(held);
    return { url: `${conn.issuer}${DEVICE_SETUP_PATH}#${ticket}` };
  }

  async options(
    ticket: string,
  ): Promise<{ options: Record<string, unknown>; back: string }> {
    const held = await this.sessions.held<Held>(ticket, false);
    if (!held) throw expired();
    return { options: held.options, back: held.back };
  }

  async finish(
    ticket: string,
    credential: Record<string, unknown>,
    name: string,
  ): Promise<void> {
    const held = await this.sessions.held<Held>(ticket, true);
    if (!held) throw expired();
    try {
      await this.client.finishSecurityKey(
        held.token,
        held.host,
        credential,
        name.trim() || 'This device',
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn(
        `A device was not accepted: ${statusOf(error) ?? String(error)}`,
      );
      throw new BadRequestException({
        code: DEVICE_NOT_ACCEPTED_CODE,
        message: 'This device was not accepted. Start again from your account.',
      });
    } finally {
      await this.sessions.discard(held.clientId, held.token);
    }
  }
}

function expired(): GoneException {
  return new GoneException({
    code: DEVICE_SETUP_EXPIRED_CODE,
    message: 'This page is no longer valid. Start again from your account.',
  });
}
