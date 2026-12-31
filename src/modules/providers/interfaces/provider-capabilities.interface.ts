import { ProviderCapabilities } from '../../management/entities/provider-capabilities.entity';
import { ProviderRegion } from '../../management/entities/provider-region.entity';
import { ProviderCredentials } from '../../management/entities/credentials.entity';
import { ValidationResultDto } from '../../management/dto/validation-result.dto';
import { NodeTopology } from '../core/node-topology';
import { HaTopology } from '../core/ha-topology';

export interface IProviderCapabilitiesService {
  getAvailableRegions(): Promise<ProviderRegion[]>;
  getSupportedInstanceTypes(): Promise<InstanceTypeInfo[]>;
  getProviderInfo(): Promise<ProviderInfo>;
  /**
   * Returns full capabilities including regions and instance types fetched from the provider API.
   * Requires valid credentials. Use for /regions and /instance-types endpoints.
   */
  getCapabilities(): Promise<ProviderCapabilities>;
  /**
   * Returns static capabilities (feature flags, pricing metadata) without any API calls.
   * Safe to call without credentials. Use for listing all available providers.
   */
  getStaticCapabilities(): ProviderCapabilities;
  /**
   * The zone and region a server placed at this location sits in. Null when
   * the provider has no declared answer, so nothing guesses a failure domain.
   */
  nodeTopology(location: string | null | undefined): NodeTopology | null;
  /**
   * The highly available layouts Flui has measured and validated on this
   * provider, by region. Empty means none yet.
   */
  haTopologies(): HaTopology[];
  getLogo(): Buffer;
  getLogoContentType(): string;
  /**
   * Validates raw credentials against the provider API before storing them.
   * Each provider implements its own validation logic.
   */
  validateCredentials(
    credentials: ProviderCredentials,
  ): Promise<ValidationResultDto>;
}

export interface InstanceTypeInfo {
  id: string;
  name: string;
  description: string;
  cpu: number;
  memory: number;
  disk: number;
  bandwidth: number;
  /** Absent when it cannot be read: zero would say it is free. */
  pricing?: {
    hourly: number;
    monthly: number;
    currency: string;
  };
  available: boolean;
}

export interface CredentialFieldDefinition {
  /** Internal key used by Flui in the request body (e.g. 'apiKey', 'secretKey') */
  key: string;
  /** Label shown in the Flui UI */
  label: string;
  /** Exact name the provider uses for this field (for UI consistency with provider docs) */
  providerLabel: string;
  /** Where to find this value in the provider console */
  hint: string;
  /** Whether the value should be masked in the UI */
  secret: boolean;
  /** Whether the field is required */
  required: boolean;
  /** How the value is written: `json`, `pem` and `multiline` take several lines. */
  format?: 'text' | 'multiline' | 'json' | 'pem' | 'url';
}

export interface ProviderCredentialFields {
  type: import('../../management/entities/credentials.entity').CredentialType;
  fields: CredentialFieldDefinition[];
  /**
   * Whether the provider supports setting an expiry on keys.
   * When true, Flui shows an optional "expires at" date picker.
   * The expiry cannot be inferred from the key — it must be entered by the user.
   */
  supportsExpiry: boolean;
  /** Where to find the values in the provider's console, step by step. */
  guide?: import('../module-host/contract.generated').ConnectionGuide;
}

export interface DnsZoneDelegation {
  /** Official guide URL explaining how to delegate/import an external domain */
  delegationGuideUrl: string;
}

export interface ProviderInfo {
  id: string;
  name: string;
  displayName: string;
  description: string;
  logoUrl: string;
  websiteUrl: string;
  documentationUrl: string;
  accessKeyDocumentationUrl?: string;
  pricingUrl?: string;
  supportUrl?: string;
  /** Describes the credential fields required to configure this provider */
  credentialFields: ProviderCredentialFields;
  /** DNS delegation info (only present when provider supports DNS zones) */
  dnsZoneDelegation?: DnsZoneDelegation;
}
