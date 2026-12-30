import { ApiClient, ApiError } from './api-client';
import { ConnectionGuide } from './connection-guide';

export interface CredentialField {
  key: string;
  label: string;
  hint?: string;
  secret: boolean;
  required: boolean;
  format?: string;
}

export interface ProviderDefinition {
  id: string;
  displayName: string;
  enabled: boolean;
  accessKeyDocumentationUrl?: string;
  credentialFields: {
    type: string;
    fields: CredentialField[];
    guide?: ConnectionGuide;
  };
}

export interface ProviderConfiguration {
  provider: string;
  status: string;
  isActive: boolean;
  enabledRegions: string[];
}

export interface ProviderRegion {
  id: string;
  available: boolean;
}

interface ValidationResult {
  success: boolean;
  message?: string;
  availableRegions?: ProviderRegion[];
}

export type CredentialValues = Record<string, string>;

export class InstallationProviders {
  constructor(private readonly api: ApiClient) {}

  definitions(): Promise<ProviderDefinition[]> {
    return this.api.get<ProviderDefinition[]>('/management/providers');
  }

  configurations(): Promise<ProviderConfiguration[]> {
    return this.api.get<ProviderConfiguration[]>('/management/configurations');
  }

  async definition(provider: string): Promise<ProviderDefinition> {
    const all = await this.definitions();
    const found = all.find((d) => d.id === provider);
    if (!found) {
      const known = all.map((d) => d.id).join(', ');
      throw new Error(
        `"${provider}" is not a provider this installation knows. Known: ${known}.`,
      );
    }
    return found;
  }

  async configuration(provider: string): Promise<ProviderConfiguration | null> {
    try {
      return await this.api.get<ProviderConfiguration>(
        `/management/configurations/${encodeURIComponent(provider)}`,
      );
    } catch (error) {
      if (error instanceof ApiError && error.statusCode === 404) return null;
      throw error;
    }
  }

  async connect(
    definition: ProviderDefinition,
    values: CredentialValues,
    options: { regions?: string[]; replace: boolean },
  ): Promise<ProviderConfiguration> {
    const provider = definition.id;
    const credentials = {
      provider,
      type: definition.credentialFields.type,
      ...(definition.credentialFields.type === 'fields'
        ? { fields: values }
        : values),
    };
    const validation = await this.api.post<ValidationResult>(
      `/management/providers/${encodeURIComponent(provider)}/validate`,
      credentials,
    );
    if (!validation.success) {
      throw new Error(
        validation.message ??
          `${definition.displayName} refused these credentials.`,
      );
    }
    if (options.replace) {
      return this.api.put<ProviderConfiguration>(
        `/management/providers/${encodeURIComponent(provider)}/credentials`,
        credentials,
      );
    }
    const enabledRegions =
      options.regions && options.regions.length > 0
        ? options.regions
        : await this.allRegions(provider, validation.availableRegions);
    if (enabledRegions.length === 0) {
      throw new Error(
        `${definition.displayName} reported no region. Name the ones to use with --regions.`,
      );
    }
    return this.api.post<ProviderConfiguration>(
      `/management/providers/${encodeURIComponent(provider)}/configure`,
      { provider, credentials, enabledRegions, additionalConfig: {} },
    );
  }

  private async allRegions(
    provider: string,
    discovered?: ProviderRegion[],
  ): Promise<string[]> {
    const regions =
      discovered && discovered.length > 0
        ? discovered
        : await this.api.get<ProviderRegion[]>(
            `/management/providers/${encodeURIComponent(provider)}/regions`,
          );
    return regions.filter((r) => r.available !== false).map((r) => r.id);
  }
}

/**
 * The key a person saved with `flui config set <provider>` stays on their
 * machine until they hand it to an installation; this reads it in the shape
 * the installation asks for.
 */
export function savedCredentials(
  stored: Record<string, unknown> | null,
  token: string | null,
  fields: CredentialField[],
): CredentialValues | null {
  const source: Record<string, unknown> = { ...stored };
  if (token && fields.length === 1) source[fields[0].key] = token;
  const values: CredentialValues = {};
  for (const field of fields) {
    const value = source[field.key];
    if (typeof value === 'string' && value !== '') values[field.key] = value;
  }
  const complete = fields
    .filter((f) => f.required)
    .every((f) => values[f.key] !== undefined);
  return complete ? values : null;
}
