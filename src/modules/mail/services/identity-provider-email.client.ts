import { Injectable } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { resolveProviderBaseUrl } from '../../oidc/services/oidc-provider-admin.service';
import {
  IdentityEmailProviderAdmin,
  toIdentityEmailProvider,
} from '../utils/identity-email-provider.util';
import type { IdentityEmailProvider } from '../utils/identity-email-provider.util';

export type {
  IdentityEmailProvider,
  IdentityEmailProviderState,
} from '../utils/identity-email-provider.util';

export interface IdentityProviderConnection {
  pat: string;
  host: string;
}

/** Flui's own service account at the identity provider, and the Host it answers to. */
export function identityProviderConnection(
  env: NodeJS.ProcessEnv = process.env,
): IdentityProviderConnection | null {
  const pat = (env.ZITADEL_SERVICE_ACCOUNT_PAT ?? '').trim();
  const issuer = (env.OIDC_ISSUER ?? env.ZITADEL_ISSUER ?? '').trim();
  if (!pat || !issuer) return null;
  return { pat, host: issuer.replace(/^https?:\/\//, '').replace(/\/$/, '') };
}

@Injectable()
export class IdentityProviderEmailClient {
  constructor(private readonly http: HttpService) {}

  private headers(conn: IdentityProviderConnection): Record<string, string> {
    return {
      Authorization: `Bearer ${conn.pat}`,
      'Content-Type': 'application/json',
      Host: conn.host,
    };
  }

  private url(path: string): string {
    return `${resolveProviderBaseUrl()}/admin/v1${path}`;
  }

  async list(
    conn: IdentityProviderConnection,
  ): Promise<IdentityEmailProvider[]> {
    const resp = await firstValueFrom(
      this.http.post(
        this.url('/email/_search'),
        {},
        { headers: this.headers(conn) },
      ),
    );
    const result = (resp.data?.result ?? []) as Record<string, unknown>[];
    return result.map(toIdentityEmailProvider);
  }

  async addHttp(
    conn: IdentityProviderConnection,
    endpoint: string,
    description: string,
  ): Promise<{ id: string; signingKey: string }> {
    const resp = await firstValueFrom(
      this.http.post(
        this.url('/email/http'),
        { endpoint, description },
        { headers: this.headers(conn) },
      ),
    );
    return { id: resp.data.id, signingKey: resp.data.signingKey };
  }

  async updateHttp(
    conn: IdentityProviderConnection,
    id: string,
    endpoint: string,
    description: string,
    rotateKey: boolean,
  ): Promise<{ signingKey: string | null }> {
    const resp = await firstValueFrom(
      this.http.put(
        this.url(`/email/http/${encodeURIComponent(id)}`),
        {
          endpoint,
          description,
          ...(rotateKey ? { expirationSigningKey: '0s' } : {}),
        },
        { headers: this.headers(conn) },
      ),
    );
    return { signingKey: resp.data?.signingKey || null };
  }

  async activate(conn: IdentityProviderConnection, id: string): Promise<void> {
    await firstValueFrom(
      this.http.post(
        this.url(`/email/${encodeURIComponent(id)}/_activate`),
        {},
        { headers: this.headers(conn) },
      ),
    );
  }
}

/** The system identity provider, behind the same calls an identity install answers. */
export function systemEmailAdmin(
  client: IdentityProviderEmailClient,
  conn: IdentityProviderConnection,
): IdentityEmailProviderAdmin {
  return {
    listEmailProviders: () => client.list(conn),
    addHttpEmailProvider: (endpoint, description) =>
      client.addHttp(conn, endpoint, description),
    updateHttpEmailProvider: (id, endpoint, description, rotateKey) =>
      client.updateHttp(conn, id, endpoint, description, rotateKey),
    activateEmailProvider: (id) => client.activate(conn, id),
  };
}
