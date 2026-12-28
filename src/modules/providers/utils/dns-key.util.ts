import { ConflictException } from '@nestjs/common';
import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { CloudProvider } from '../enums/cloud-provider.enum';
import {
  AccessKeyPair,
  ICredentialProvider,
} from '../interfaces/credential-provider.interface';
import { NoSavedKeyException } from './no-saved-key.exception';

const nameOf = (provider: string): string =>
  provider.charAt(0).toUpperCase() + provider.slice(1);

export function dnsAccountKeyWarning(provider: string): string {
  return (
    `Certificates for the DNS zones at ${nameOf(provider)} use the key of the whole account, and a copy of it is kept on every cluster those zones are assigned to. ` +
    `Connect a key made for DNS with \`flui provider connect ${provider} --for dns\`.`
  );
}

export function unreadableDnsKey(provider: string): string {
  return (
    `The key connected for DNS at ${nameOf(provider)} is saved and cannot be read. ` +
    `Connect it again with \`flui provider connect ${provider} --for dns\`.`
  );
}

export interface DnsKey<T> {
  key: T;
  source: 'dns' | 'account';
}

/** The key connected for DNS when there is one, the account key otherwise. */
async function dnsKeyOrAccount<T>(
  provider: CloudProvider,
  read: (purpose: CredentialPurpose) => Promise<T>,
): Promise<DnsKey<T>> {
  try {
    return { key: await read(CredentialPurpose.DNS), source: 'dns' };
  } catch (err) {
    if (!(err instanceof NoSavedKeyException)) {
      const why = err instanceof Error ? err.message : String(err);
      throw new ConflictException(`${unreadableDnsKey(provider)} (${why})`);
    }
    return { key: await read(CredentialPurpose.COMPUTE), source: 'account' };
  }
}

export function dnsApiToken(
  credentials: ICredentialProvider,
  provider: CloudProvider,
): Promise<DnsKey<string>> {
  return dnsKeyOrAccount(provider, (purpose) =>
    credentials.getActiveApiToken(provider, purpose),
  );
}

export function dnsKeyPair(
  credentials: ICredentialProvider,
  provider: CloudProvider,
): Promise<DnsKey<AccessKeyPair>> {
  return dnsKeyOrAccount(provider, (purpose) =>
    credentials.getActiveAccessKeyPair(provider, purpose),
  );
}
