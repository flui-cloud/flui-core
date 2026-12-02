import { SetMetadata } from '@nestjs/common';

export const INSTALLATION_KEYS_KEY = 'iam:installationKeys';

/**
 * This route changes one of the installation's keys — a provider account, a DNS
 * zone or certificate issuer, a mail connection, object storage. It then also
 * needs `installation:keys`, held over the whole installation, on top of
 * whatever else it asks for.
 */
export const InstallationKeys = () => SetMetadata(INSTALLATION_KEYS_KEY, true);
