import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Global, Logger, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { EncryptionModule } from '../../shared/encryption/encryption.module';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { DatabaseOperationStore } from './database-operation-store';
import { ModuleLibrary } from './module-library';
import {
  PROVIDER_INSTALLATION_ROW,
  ProviderInstallationEntity,
} from './provider-installation.entity';
import {
  PROVIDER_MODULES,
  ProviderModules,
  cipherOf,
  modulesInUse,
} from './provider-modules';
import { ProviderOperationEntity } from './provider-operation.entity';

const BUNDLED = '/app/provider-modules';

/** Written once, by whichever copy of the API gets there first. */
export async function installationIn(
  rows: Repository<ProviderInstallationEntity>,
): Promise<string> {
  const id = PROVIDER_INSTALLATION_ROW;
  await rows
    .createQueryBuilder()
    .insert()
    .values({ id, installation: randomUUID() })
    .orIgnore()
    .execute();
  return (await rows.findOneByOrFail({ id })).installation;
}

/** The API's side: journal and name of the installation in the database. */
@Global()
@Module({
  imports: [
    ConfigModule,
    EncryptionModule,
    TypeOrmModule.forFeature([
      ProviderOperationEntity,
      ProviderInstallationEntity,
    ]),
  ],
  providers: [
    {
      provide: PROVIDER_MODULES,
      useFactory: (
        config: ConfigService,
        encryption: EncryptionService,
        operations: Repository<ProviderOperationEntity>,
        installations: Repository<ProviderInstallationEntity>,
      ) => {
        const uid =
          Number(config.get('FLUI_PROVIDER_MODULES_UID')) || undefined;
        const runAs = { uid, gid: uid };
        const logger = new Logger('ProviderModules');
        let installation: Promise<string> | undefined;
        return new ProviderModules({
          enabled: modulesInUse(config),
          library: new ModuleLibrary(
            join(homedir(), '.flui', 'provider-modules'),
            config.get('FLUI_PROVIDER_MODULES_DIR') ?? BUNDLED,
            runAs,
          ),
          journal: new DatabaseOperationStore(operations, cipherOf(encryption)),
          installation: () =>
            (installation ??= installationIn(installations).catch((error) => {
              installation = undefined;
              throw error;
            })),
          runAs,
          log: (provider, line) => logger.debug(`${provider}: ${line}`),
        });
      },
      inject: [
        ConfigService,
        EncryptionService,
        getRepositoryToken(ProviderOperationEntity),
        getRepositoryToken(ProviderInstallationEntity),
      ],
    },
  ],
  exports: [PROVIDER_MODULES],
})
export class ProviderModulesModule {}
