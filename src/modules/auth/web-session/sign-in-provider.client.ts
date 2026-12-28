import { Injectable } from '@nestjs/common';
import axios, { AxiosError } from 'axios';
import {
  resolveProviderBaseUrl,
  resolveProviderPublicHost,
} from '../../oidc/services/oidc-provider-admin.service';

const ANSWER_WITHIN_MS = 8_000;

export interface ProviderTokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt: Date;
}

/** The provider said no: the sign-in or the session is over. */
export class ProviderRefusedError extends Error {
  constructor(readonly code: string) {
    super(`The identity provider refused: ${code}`);
  }
}

/** The provider did not answer, which says nothing about the session. */
export class ProviderSilentError extends Error {}

/** The token endpoint of the identity provider, called by the API and never by the page. */
@Injectable()
export class SignInProviderClient {
  exchange(params: {
    clientId: string;
    code: string;
    verifier: string;
    redirectUri: string;
  }): Promise<ProviderTokens> {
    return this.token({
      grant_type: 'authorization_code',
      client_id: params.clientId,
      code: params.code,
      code_verifier: params.verifier,
      redirect_uri: params.redirectUri,
    });
  }

  renew(clientId: string, refreshToken: string): Promise<ProviderTokens> {
    return this.token({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
    });
  }

  /** Best effort: the session has already ended on Flui's side. */
  async revoke(clientId: string, refreshToken: string): Promise<void> {
    await this.post('/oauth/v2/revoke', {
      client_id: clientId,
      token: refreshToken,
      token_type_hint: 'refresh_token',
    }).catch(() => undefined);
  }

  private async token(form: Record<string, string>): Promise<ProviderTokens> {
    const body = await this.post('/oauth/v2/token', form);
    const accessToken = body.access_token;
    if (typeof accessToken !== 'string' || !accessToken) {
      throw new ProviderRefusedError('no_access_token');
    }
    return {
      accessToken,
      refreshToken: textOf(body.refresh_token),
      idToken: textOf(body.id_token),
      expiresAt: new Date(Date.now() + (Number(body.expires_in) || 300) * 1000),
    };
  }

  private async post(
    path: string,
    form: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    try {
      const { data } = await axios.post<Record<string, unknown>>(
        `${resolveProviderBaseUrl()}${path}`,
        new URLSearchParams(form).toString(),
        {
          timeout: ANSWER_WITHIN_MS,
          maxRedirects: 0,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Host: resolveProviderPublicHost(),
          },
        },
      );
      return data ?? {};
    } catch (error) {
      const answer = (error as AxiosError<{ error?: unknown }>).response;
      if (answer && answer.status >= 400 && answer.status < 500) {
        if (answer.status !== 408 && answer.status !== 429) {
          throw new ProviderRefusedError(
            textOf(answer.data?.error) ?? `http_${answer.status}`,
          );
        }
      }
      // The error object holds the form that was sent, tokens included.
      throw new ProviderSilentError('The identity provider did not answer');
    }
  }
}

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;
