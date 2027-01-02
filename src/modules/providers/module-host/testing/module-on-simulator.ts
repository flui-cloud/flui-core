import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudProvider } from '../../enums/cloud-provider.enum';
import { AddedProviders } from '../added-providers';
import { Descriptor } from '../contract.generated';
import { FileOperationStore } from '../file-operation-store';
import { ProviderModules } from '../provider-modules';

/**
 * The real modules, each with its simulated provider. Build them with
 * `scripts/build-fake.sh` in flui-infra and point FLUI_FAKE_MODULE_DIR at them.
 */
const DIR = process.env.FLUI_FAKE_MODULE_DIR ?? '';

const binaryOf = (id: string) => join(DIR, `flui-provider-${id}-hurried`);

export const simulators = !!DIR;

/** A module working on its simulated provider, as Flui would find it. */
export class ModuleOnSimulator {
  private constructor(
    readonly found: AddedProviders,
    private readonly address: string,
    private readonly modules: ProviderModules,
    private readonly cloud: ChildProcess,
    private readonly folder: string,
  ) {}

  static async start(id: string): Promise<ModuleOnSimulator> {
    const binary = binaryOf(id);
    const cloud = spawn(join(DIR, `fake${id}`), {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const address = await new Promise<string>((ready) =>
      cloud.stdout.once('data', (text) => ready(String(text).trim())),
    );
    const descriptor = JSON.parse(
      execFileSync(binary, ['describe']).toString(),
    ) as Descriptor;
    const folder = await mkdtemp(join(tmpdir(), 'flui-module-'));
    const fields = await (await fetch(`${address}/_fields`)).json();
    const installed = { descriptor, path: binary };
    const modules = new ProviderModules({
      enabled: [id],
      library: {
        list: async () => [installed],
        find: async () => installed,
      } as never,
      installation: async () => 'installation-a',
      journal: new FileOperationStore(join(folder, 'operations'), {
        seal: (text) => text,
        open: (text) => text,
      }),
    });
    const access = {
      credentials: saved(descriptor, fields),
      settings: { address },
    };
    const known = Object.values(CloudProvider).includes(id as CloudProvider);
    const found = await AddedProviders.find(
      modules,
      access,
      known ? [await modules.open(id, access)] : [],
    );
    return new ModuleOnSimulator(found, address, modules, cloud, folder);
  }

  /** Everything the provider has right now. */
  async things(): Promise<unknown[]> {
    return (await fetch(`${this.address}/_things`)).json();
  }

  async stop(): Promise<void> {
    await this.modules.onModuleDestroy();
    this.cloud.kill();
    await rm(this.folder, { recursive: true, force: true });
  }
}

/** The credentials as this installation would have saved them. */
function saved(descriptor: Descriptor, fields: Record<string, string>) {
  const named = Object.fromEntries(
    descriptor.connection.fields.map(({ key, savedAs }) => [
      savedAs ?? key,
      fields[key],
    ]),
  );
  return {
    getActiveApiToken: async () => named.apiKey,
    getActiveAccessKeyPair: async () => named,
    getActiveFields: async () => fields,
  } as never;
}
