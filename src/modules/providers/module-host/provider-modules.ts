import { createHash } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { ICredentialProvider } from '../interfaces/credential-provider.interface';
import {
  Connection,
  ConnectionReport,
  Descriptor,
  ImmediateMethod,
  ModuleMethod,
  ModuleMethods,
  Resource,
  SteppedMethod,
} from './contract.generated';
import { RecordCipher } from './file-operation-store';
import { ModuleCallError } from './module-error';
import { InstalledModule, ModuleLibrary } from './module-library';
import { ModuleProcess } from './module-process';
import {
  MemoryOperationStore,
  OperationRunner,
  OperationStore,
  RunOptions,
} from './operation-runner';
import {
  connectionFrom,
  SavedCredentials,
  savedName,
  savedTogether,
} from './module-connection';
import { dnsKeyOrAccount, noDnsKey } from '../utils/dns-key.util';
import { NoSavedKeyException } from '../utils/no-saved-key.exception';

/** Which providers run from a module, separated by commas. */
export const PROVIDER_MODULES_SWITCH = 'FLUI_PROVIDER_MODULES';

export const PROVIDER_MODULES = 'PROVIDER_MODULES';

export function modulesInUse(config: ConfigService): string[] {
  return (config.get<string>(PROVIDER_MODULES_SWITCH) ?? '')
    .split(',')
    .map((provider) => provider.trim().toLowerCase())
    .filter(Boolean);
}

export function cipherOf(encryption: {
  encrypt(text: string): string;
  decrypt(sealed: string): string;
}): RecordCipher {
  return {
    seal: (text) => encryption.encrypt(text),
    open: (sealed) => encryption.decrypt(sealed),
  };
}

const IDLE_MS = 10 * 60_000;

/**
 * What makes something new. Only these are kept between one run and the next:
 * the others can be asked again from the start, and going on from an old
 * position would act on a state that has changed since.
 */
const MAKING: ReadonlySet<SteppedMethod> = new Set<SteppedMethod>([
  'servers.create',
  'networks.create',
  'networks.addSubnet',
  'networks.attachServer',
  'firewalls.create',
]);

export interface ProviderModulesOptions {
  /** The providers whose module is used in place of the code in this repository. */
  enabled: string[];
  library: ModuleLibrary;
  journal: OperationStore;
  /** Marks everything made, so two installations on one account stay apart. */
  installation: () => Promise<string>;
  runAs?: { uid?: number; gid?: number };
  log?: (provider: string, line: string) => void;
}

export interface GatewayAccess {
  credentials: ICredentialProvider;
  /** Settings that come from this installation's environment. */
  settings?: Record<string, string | undefined>;
}

/** The provider modules this copy of Flui uses, one process each. */
export class ProviderModules {
  private readonly running: ModuleProcess[] = [];

  constructor(private readonly options: ProviderModulesOptions) {}

  /** Nothing when the provider still runs from the code in this repository. */
  async open(
    provider: string,
    access: GatewayAccess,
  ): Promise<ModuleGateway | undefined> {
    if (!this.options.enabled.includes(provider)) return undefined;
    const module = await this.options.library.find(provider);
    if (!module) throw ModuleCallError.unusable(provider);
    return this.start(module, access);
  }

  /**
   * The modules of providers Flui has no code of its own for: being here is
   * enough to use them.
   */
  async openAdded(
    ownCode: readonly string[],
    access: GatewayAccess,
  ): Promise<ModuleGateway[]> {
    const added = new Map<string, InstalledModule>();
    for (const module of await this.options.library.list()) {
      const { id } = module.descriptor;
      if (ownCode.includes(id) || added.has(id)) continue;
      added.set(id, module);
    }
    return [...added.values()].map((module) => this.start(module, access));
  }

  /** What every module here says about its provider, without starting any. */
  async described(): Promise<Descriptor[]> {
    const newest = new Map<string, Descriptor>();
    for (const { descriptor } of await this.options.library.list()) {
      if (!newest.has(descriptor.id)) newest.set(descriptor.id, descriptor);
    }
    return [...newest.values()];
  }

  private start(module: InstalledModule, access: GatewayAccess): ModuleGateway {
    const provider = module.descriptor.id;
    const process = new ModuleProcess({
      provider,
      name: module.descriptor.name,
      path: module.path,
      idleMs: IDLE_MS,
      ...this.options.runAs,
      onLog: (line) => this.options.log?.(provider, line),
    });
    this.running.push(process);
    return new ModuleGateway(module.descriptor, process, this.options, access);
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(this.running.map((process) => process.close()));
  }
}

/**
 * A key ends up in a label, and the strictest provider takes 63 letters,
 * digits, dots and dashes. What it stands for is in the journal.
 */
export function labelSafe(provider: string, key: string): string {
  if (!key.includes('/')) return key;
  const kind = key.slice(0, key.indexOf('/'));
  const digest = createHash('sha256')
    .update(`${provider}\n${key}`)
    .digest('hex')
    .slice(0, 40);
  return `${kind}-${digest}`;
}

/** One provider, reached through its module with the account connected to it. */
export class ModuleGateway {
  private account?: { of: string } & ConnectionReport['account'];

  constructor(
    readonly descriptor: Descriptor,
    private readonly process: Pick<ModuleProcess, 'call' | 'step'>,
    private readonly options: Pick<
      ProviderModulesOptions,
      'journal' | 'installation'
    >,
    private readonly access: GatewayAccess,
  ) {}

  has(method: ModuleMethod): boolean {
    return this.descriptor.methods.includes(method);
  }

  async call<M extends ImmediateMethod>(
    method: M,
    params: ModuleMethods[M]['params'],
  ): Promise<ModuleMethods[M]['result']> {
    return this.process.call(method, await this.connection(), params);
  }

  /**
   * With the key connected for DNS, or the account's when there is none; with
   * the one given when it is not saved yet.
   */
  async callForDns<M extends ImmediateMethod>(
    method: M,
    params: ModuleMethods[M]['params'],
    key?: SavedCredentials,
  ): Promise<ModuleMethods[M]['result']> {
    const connection = key
      ? connectionFrom(this.dnsForm, key, this.access.settings)
      : (
          await dnsKeyOrAccount(
            this.descriptor.id,
            (purpose) => this.connection(purpose),
            this.descriptor.dns?.keyRequired
              ? noDnsKey(this.descriptor)
              : undefined,
          )
        ).key;
    return this.process.call(method, connection, params);
  }

  /** A key as this installation keeps it, under the names it is saved by. */
  async savedKey(purpose: CredentialPurpose): Promise<SavedCredentials> {
    const form = this.formOf(purpose);
    const { secrets, settings } = await this.connection(purpose);
    const values = { ...settings, ...secrets };
    return Object.fromEntries(
      form.connection.fields.map((field) => [
        savedName(form, field),
        values[field.key],
      ]),
    );
  }

  /** The same, also before an account is connected or when it is refused. */
  async callOpen<M extends ImmediateMethod>(
    method: M,
    params: ModuleMethods[M]['params'],
  ): Promise<ModuleMethods[M]['result']> {
    try {
      return await this.call(method, params);
    } catch (error) {
      const without =
        error instanceof NotFoundException ||
        (error instanceof ModuleCallError &&
          error.code === 'invalid_credentials');
      if (!without) throw error;
      const nobody = connectionFrom(this.descriptor, {}, this.access.settings);
      return this.process.call(method, nobody, params);
    }
  }

  /** Tries an account that is not saved yet. */
  check(credentials: SavedCredentials): Promise<ConnectionReport> {
    const connection = connectionFrom(
      this.descriptor,
      credentials,
      this.access.settings,
    );
    return this.process.call('connection.check', connection, {});
  }

  /** `key` names the thing, so a second run finds what the first one made. */
  async run<M extends SteppedMethod>(
    method: M,
    key: string,
    params: ModuleMethods[M]['params'],
    options?: RunOptions,
  ): Promise<{ value: ModuleMethods[M]['result']; resources: Resource[] }> {
    const connection = await this.connection();
    const kept = MAKING.has(method);
    const store = kept ? this.options.journal : new MemoryOperationStore();
    const account = kept ? await this.accountOf(connection) : undefined;
    return new OperationRunner(this.process, store).run(
      {
        key: this.safe(key),
        method,
        params,
        provider: this.descriptor.id,
        installation: await this.options.installation(),
        accountFingerprint: account?.fingerprint ?? '',
      },
      connection,
      {
        ...options,
        sameAccount: account?.fromCredential
          ? async (made) => !made.length || this.isHere(key, made)
          : undefined,
      },
    );
  }

  /** Whether an earlier run started making this and left it half way. */
  async unfinished(key: string, method: SteppedMethod): Promise<boolean> {
    const record = await this.options.journal.load(this.safe(key), method);
    return (
      record?.state === 'running' ||
      (record?.state === 'failed' && record.resources.length > 0)
    );
  }

  async forget(key: string, method: SteppedMethod): Promise<void> {
    await this.options.journal.forget(this.safe(key), method);
  }

  /**
   * Once a thing is deleted. Otherwise the same thing asked for again right
   * away is taken for one the provider is only slow to show.
   */
  async forgetMade(
    labels: Record<string, string> | undefined,
    method: SteppedMethod,
  ): Promise<void> {
    const key = labels?.['flui-key'];
    const own =
      labels?.['flui-installation'] === (await this.options.installation());
    if (!key || !own || (await this.unfinished(key, method))) return;
    await this.forget(key, method);
  }

  /** Everything at the provider that was made under this key. */
  async madeUnder(key: string): Promise<Resource[]> {
    const installation = await this.options.installation();
    const found: Resource[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.call('resources.find', {
        installation,
        key: this.safe(key),
        cursor,
      });
      found.push(...page.resources);
      cursor = page.cursor;
    } while (cursor);
    return found;
  }

  private safe(key: string): string {
    return labelSafe(this.descriptor.id, key);
  }

  /** A key for DNS is asked for with a form of its own. */
  private get dnsForm(): Pick<Descriptor, 'id' | 'connection'> {
    const { id, connection, dns } = this.descriptor;
    return { id, connection: dns?.connection ?? connection };
  }

  private formOf(purpose?: CredentialPurpose) {
    return purpose === CredentialPurpose.DNS ? this.dnsForm : this.descriptor;
  }

  private async connection(purpose?: CredentialPurpose): Promise<Connection> {
    const { credentials, settings } = this.access;
    const form = this.formOf(purpose);
    const provider = form.id as Parameters<
      ICredentialProvider['getActiveApiToken']
    >[0];
    const saved = new Set(
      form.connection.fields.flatMap(({ savedAs }) => savedAs ?? []),
    );
    if (savedTogether(form)) {
      try {
        const fields = await credentials.getActiveFields(provider, purpose);
        return connectionFrom(form, fields, settings);
      } catch (error) {
        // Saved before a newer module asked for one field more.
        if (!(error instanceof NoSavedKeyException) || !saved.size) throw error;
      }
    }
    const values: SavedCredentials = saved.has('apiKey')
      ? { apiKey: await credentials.getActiveApiToken(provider, purpose) }
      : { ...(await credentials.getActiveAccessKeyPair(provider, purpose)) };
    return connectionFrom(form, values, settings);
  }

  private async isHere(key: string, made: Resource[]): Promise<boolean> {
    const found = await this.madeUnder(key);
    return made.some((one) =>
      found.some((other) => other.type === one.type && other.id === one.id),
    );
  }

  private async accountOf(
    connection: Connection,
  ): Promise<ConnectionReport['account']> {
    const of = createHash('sha256')
      .update(JSON.stringify(connection))
      .digest('hex');
    if (this.account?.of !== of) {
      const { account } = await this.process.call(
        'connection.check',
        connection,
        {},
      );
      this.account = { ...account, of };
    }
    return this.account;
  }
}
