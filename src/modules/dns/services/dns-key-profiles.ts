import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { AccessService } from '../../access/services/access.service';
import { providerName } from '../../infrastructure/clusters/utils/provider-name';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { ScalewayDnsService } from '../../providers/implementations/scaleway/scaleway-dns.service';
import { ICredentialProvider } from '../../providers/interfaces/credential-provider.interface';
import { IDnsProvider } from '../../providers/interfaces/dns-provider.interface';
import {
  ADDED_PROVIDERS,
  AddedProviders,
} from '../../providers/module-host/added-providers';
import {
  ConnectionField,
  ConnectionGuide,
} from '../../providers/module-host/contract.generated';
import {
  SavedCredentials,
  savedGuide,
  savedName,
  savedTogether,
} from '../../providers/module-host/module-connection';
import { ModuleDnsSource } from '../../providers/module-host/module-dns';
import { HetznerDnsService } from '../../providers/services/hetzner-dns.service';
import { dnsAccountKeyWarning } from '../../providers/utils/dns-key.util';

type KeyField = Pick<
  ConnectionField,
  'key' | 'label' | 'hint' | 'secret' | 'required' | 'format'
>;

/** What tells the DNS of one provider from another where its key is concerned. */
export interface DnsKeyProfile {
  provider: DnsProvider;
  cloud: CloudProvider;
  name: string;
  fields: KeyField[];
  guide?: ConnectionGuide;
  /** What to do when the key is not the right one. */
  howTo: string;
  /** How long a key just made can take to be accepted. */
  settlesInMs: number;
  /** The key of the account opens none of the domains. */
  keyRequired?: boolean;
  /** Said while only the key of the whole account is there. */
  accountKeyWarning: string;
  saved(
    credentials: ICredentialProvider,
    purpose: CredentialPurpose,
  ): Promise<SavedCredentials>;
  save(access: AccessService, key: SavedCredentials): Promise<{ id: string }>;
  dnsWith(key: SavedCredentials): IDnsProvider;
}

const field = (key: string, label: string, secret: boolean): KeyField => ({
  key,
  label,
  hint: '',
  secret,
  required: true,
  format: 'text',
});

/** Connecting waits for it while the person looks on. */
const LONGEST_WAIT_SECONDS = 60;
const NOTES = 'Used for DNS records and certificates only';

@Injectable()
export class DnsKeyProfiles {
  private readonly profiles: Map<string, DnsKeyProfile>;

  constructor(
    config: ConfigService,
    @Optional()
    @Inject(ADDED_PROVIDERS)
    added?: AddedProviders,
  ) {
    const all = [
      hetzner(config),
      scaleway(),
      ...(added?.dns ?? []).map(ofModule),
    ];
    this.profiles = new Map(all.map((one) => [one.provider, one]));
  }

  all(): DnsKeyProfile[] {
    return [...this.profiles.values()];
  }

  ofCloud(cloud: CloudProvider): DnsKeyProfile | undefined {
    return this.all().find((one) => one.cloud === cloud);
  }

  of(provider: DnsProvider): DnsKeyProfile {
    const profile = this.profiles.get(provider);
    if (profile) return profile;
    throw new NotFoundException(
      `Flui has no DNS at "${provider}". DNS keys are for: ${[...this.profiles.keys()].join(', ')}.`,
    );
  }
}

/** The values a person gave, checked against the fields there are. */
export function keyGiven(
  { name, fields }: DnsKeyProfile,
  given: Record<string, string | undefined>,
): SavedCredentials {
  const values = fields.flatMap(({ key }) => {
    const value = given[key]?.trim();
    return value ? [[key, value]] : [];
  });
  const missing = fields.filter(
    (one) => one.required && !values.some(([key]) => key === one.key),
  );
  if (missing.length > 0) {
    throw new BadRequestException(
      `To connect ${name}, fill in: ${missing.map(({ label }) => label).join(', ')}`,
    );
  }
  return Object.fromEntries(values);
}

/** Whether two keys open the same thing, whatever is saved beside them. */
export function sameKey(
  { fields }: DnsKeyProfile,
  one: SavedCredentials,
  other: SavedCredentials,
): boolean {
  return fields
    .filter(({ secret }) => secret)
    .every(({ key }) => one[key] === other[key]);
}

const asToken = (token: string) =>
  ({
    getActiveApiToken: () => Promise.resolve(token),
  }) as unknown as ICredentialProvider;

function hetzner(config: ConfigService): DnsKeyProfile {
  const cloud = CloudProvider.HETZNER;
  return {
    provider: DnsProvider.HETZNER,
    cloud,
    name: providerName(cloud),
    fields: [field('apiKey', 'API token', true)],
    howTo:
      'A Hetzner token reaches one project: move the zones to a project of their own, then create the token there with read and write access.',
    settlesInMs: 0,
    accountKeyWarning: dnsAccountKeyWarning(DnsProvider.HETZNER),
    saved: async (credentials, purpose) => ({
      apiKey: await credentials.getActiveApiToken(cloud, purpose),
    }),
    save: (access, key) =>
      access.createApiToken({ ...kept(cloud), token: key.apiKey! }),
    dnsWith: (key) => new HetznerDnsService(config, asToken(key.apiKey!)),
  };
}

function scaleway(): DnsKeyProfile {
  const cloud = CloudProvider.SCALEWAY;
  return {
    provider: DnsProvider.SCALEWAY,
    cloud,
    name: providerName(cloud),
    fields: [
      field('accessKey', 'Access key ID', false),
      field('secretKey', 'Secret key', true),
    ],
    howTo:
      'Give the key the DomainsDNSFullAccess permission on the project that holds the zones. Scaleway can take about five minutes to apply a new permission.',
    settlesInMs: 0,
    accountKeyWarning: dnsAccountKeyWarning(DnsProvider.SCALEWAY),
    saved: async (credentials, purpose) => ({
      secretKey: await credentials.getActiveApiToken(cloud, purpose),
    }),
    save: (access, { accessKey, secretKey }) =>
      access.createAccessKeyPair({
        ...kept(cloud),
        accessKey: accessKey!,
        secretKey: secretKey!,
      }),
    dnsWith: (key) => new ScalewayDnsService(asToken(key.secretKey!)),
  };
}

function ofModule(source: ModuleDnsSource): DnsKeyProfile {
  const { provider, name, connection, settlesIn } = source;
  const cloud = provider as unknown as CloudProvider;
  const form = { connection };
  const guide = savedGuide(form);
  const keys = new Set(connection.fields.map((one) => savedName(form, one)));
  return {
    provider,
    cloud,
    name,
    fields: connection.fields.map((one) => ({
      key: savedName(form, one),
      label: one.label,
      hint: one.hint,
      secret: one.secret,
      required: one.required,
      format: one.format,
    })),
    ...(source.keyRequired ? { keyRequired: true } : {}),
    ...(guide ? { guide } : {}),
    howTo: `Follow the steps of \`flui provider connect ${provider} --for dns\` to make one that does.`,
    settlesInMs: Math.min(settlesIn ?? 0, LONGEST_WAIT_SECONDS) * 1000,
    accountKeyWarning:
      `No key made for the domains at ${name} is connected, so Flui tries the one of the whole account, which may not be allowed to change them. ` +
      `Connect one with \`flui provider connect ${provider} --for dns\`.`,
    saved: (_credentials, purpose) => source.saved(purpose),
    save: (access, key) => {
      if (savedTogether(form)) {
        return access.createCredentialFields({
          ...kept(cloud),
          fields: key as Record<string, string>,
        });
      }
      return keys.has('apiKey')
        ? access.createApiToken({ ...kept(cloud), token: key.apiKey! })
        : access.createAccessKeyPair({
            ...kept(cloud),
            accessKey: key.accessKey!,
            secretKey: key.secretKey!,
          });
    },
    dnsWith: (key) => source.open(key),
  };
}

const kept = (provider: CloudProvider) => ({
  provider,
  label: `${provider} DNS`,
  notes: NOTES,
  purpose: CredentialPurpose.DNS,
});
