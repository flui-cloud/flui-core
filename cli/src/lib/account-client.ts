import { ApiClient } from './api-client';
import { ConfigStorage } from './config-storage';

export interface AccountFactor {
  id: string;
  name: string;
  ready: boolean;
}

export interface AccountLink {
  idpId: string;
  provider: string;
  externalUserId: string;
  externalUserName: string;
}

export interface AccountOverview {
  profile: {
    userName: string;
    email: string | null;
    emailVerified: boolean;
    firstName: string | null;
    lastName: string | null;
    displayName: string | null;
  };
  security: {
    password: boolean;
    totp: boolean;
    passkeys: AccountFactor[];
    securityKeys: AccountFactor[];
    links: AccountLink[];
  };
  limits: { guest: boolean; canUnlink: boolean };
}

export interface SignedInBrowser {
  id: string;
  device: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  notifications: boolean;
}

export const NOTIFY_LEVELS = ['all', 'important', 'nothing'] as const;
export type NotifyLevel = (typeof NOTIFY_LEVELS)[number];

export interface NotificationChoice {
  about: 'application' | 'project';
  id: string;
  name: string;
  level: NotifyLevel;
}

export interface EmailChoices {
  available: boolean;
  warnings: boolean;
  topics: {
    topic: string;
    label: string;
    on: boolean;
    onlyWarnings: boolean;
  }[];
}

/**
 * The caller's own account; no call names a user, the API reads it from the
 * key. A key reads it, changes the name, signs browsers out, stops their
 * notifications, chooses what they and its emails are about, nothing more.
 */
export class AccountClient {
  constructor(private readonly api: ApiClient) {}

  static fromConfig(profile?: string): AccountClient {
    const cfg = new ConfigStorage(profile);
    return new AccountClient(
      new ApiClient({
        baseUrl: cfg.getApiUrlOrThrow(),
        apiKey: cfg.getApiKeyOrThrow(),
      }),
    );
  }

  overview(): Promise<AccountOverview> {
    return this.api.get('/account');
  }

  updateProfile(change: {
    firstName: string;
    lastName: string;
    displayName?: string;
  }): Promise<AccountOverview['profile']> {
    return this.api.put('/account/profile', change);
  }

  sessions(): Promise<SignedInBrowser[]> {
    return this.api.get('/account/sessions');
  }

  notificationsOff(id: string): Promise<void> {
    return this.api.delete(`/account/notifications/${encodeURIComponent(id)}`);
  }

  notificationChoices(): Promise<NotificationChoice[]> {
    return this.api.get('/account/notifications/choices');
  }

  chooseNotifications(
    about: NotificationChoice['about'],
    id: string,
    level: NotifyLevel | 'default',
  ): Promise<void> {
    const path = `/account/notifications/choices/${about}/${encodeURIComponent(id)}`;
    return level === 'default'
      ? this.api.delete(path)
      : this.api.put(path, { level });
  }

  emails(): Promise<EmailChoices> {
    return this.api.get('/account/emails');
  }

  chooseEmail(topic: string, on: boolean): Promise<void> {
    return this.api.put(`/account/emails/${encodeURIComponent(topic)}`, { on });
  }

  /** One browser, or every one of them. */
  signOut(id?: string): Promise<{ ended: number }> {
    return this.api.delete(
      id ? `/account/sessions/${encodeURIComponent(id)}` : '/account/sessions',
    );
  }
}
