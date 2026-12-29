import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'dotenv';
import { ConfigService } from '@nestjs/config';
import { EncryptionService } from 'src/modules/shared/encryption/services/encryption.service';
import {
  FileOperationStore,
  putOnce,
} from 'src/modules/providers/module-host/file-operation-store';
import { ModuleLibrary } from 'src/modules/providers/module-host/module-library';
import {
  ProviderModules,
  cipherOf,
  modulesInUse,
} from 'src/modules/providers/module-host/provider-modules';
import { ProfileManager } from './profile-manager';

/** The settings the other commands see, for one that does not start all of Flui. */
export function cliSettings(): ConfigService {
  const from = (folder: string) => {
    try {
      return parse(readFileSync(join(folder, '.env'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  };
  return new ConfigService({
    ...from(process.cwd()),
    ...from(ProfileManager.BASE_DIR),
    ...process.env,
  });
}

export function cliModuleLibrary(config: ConfigService): ModuleLibrary {
  return new ModuleLibrary(
    join(ProfileManager.BASE_DIR, 'provider-modules'),
    config.get('FLUI_PROVIDER_MODULES_DIR'),
  );
}

/** Modules are shared by every profile; what was made with them is not. */
export function cliProviderModules(
  config: ConfigService,
  encryption: EncryptionService,
): ProviderModules {
  const profile = ProfileManager.getProfileDir();
  return new ProviderModules({
    enabled: modulesInUse(config),
    library: cliModuleLibrary(config),
    journal: new FileOperationStore(
      join(profile, 'provider-operations'),
      cipherOf(encryption),
    ),
    installation: () => installationIn(profile),
  });
}

/** The first run writes it; two at once end up with the same one. */
export async function installationIn(profile: string): Promise<string> {
  const path = join(profile, 'installation');
  const read = () => readFile(path, 'utf8').then((text) => text.trim());
  const known = await read().catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  if (known) return known;
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const draft = `${path}.${randomUUID()}`;
  await writeFile(draft, `${randomUUID()}\n`, { mode: 0o600 });
  try {
    await putOnce(draft, path);
  } finally {
    await rm(draft, { force: true });
  }
  return read();
}
