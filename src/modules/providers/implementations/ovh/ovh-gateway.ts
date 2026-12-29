import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CloudProvider } from '../../enums/cloud-provider.enum';
import { ICredentialProvider } from '../../interfaces/credential-provider.interface';
import {
  ModuleGateway,
  ProviderModules,
} from '../../module-host/provider-modules';

export const OVH_GATEWAY = 'OVH_GATEWAY';

/** OVH through its module when this installation asks for it, or nothing. */
export async function ovhGateway(
  config: ConfigService,
  credentials: ICredentialProvider,
  modules?: ProviderModules,
): Promise<ModuleGateway | null> {
  try {
    const gateway = await modules?.open(CloudProvider.OVH, {
      credentials,
      settings: {
        authUrl: config.get('OVH_OS_AUTH_URL'),
        userDomain: config.get('OVH_OS_USER_DOMAIN_NAME'),
        projectDomain: config.get('OVH_OS_PROJECT_DOMAIN_NAME'),
      },
    });
    return gateway ?? null;
  } catch (error) {
    new Logger('OvhProviderModule').error(
      `The OVHcloud module was asked for and cannot be used, so the built-in code runs instead: ${(error as Error).message}`,
    );
    return null;
  }
}
