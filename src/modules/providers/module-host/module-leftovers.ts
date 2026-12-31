import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { Resource, Server } from './contract.generated';
import { OperationFailedError } from './operation-runner';
import { ModuleGateway } from './provider-modules';

/** Whoever waits is told why it failed, even while a provider still holds on to what it refused. */
const LONGEST_CLEANING_MS = 30_000;

/** What a creation left at the provider that nobody uses. */
export class ModuleLeftovers {
  private readonly cleaning = new Map<string, Promise<void>>();

  constructor(
    private readonly module: ModuleGateway,
    private readonly logger: Logger,
  ) {}

  /** Makes one thing, or leaves nothing of it at the provider. */
  async wholeOrNothing<T>(
    key: string,
    name: string,
    make: () => Promise<T>,
  ): Promise<T> {
    await this.settled(key);
    try {
      return await make();
    } catch (error) {
      if (error instanceof OperationFailedError) {
        await Promise.race([
          this.cleanUp(key, name, error),
          sleep(LONGEST_CLEANING_MS, undefined, { ref: false }),
        ]);
      }
      throw error;
    }
  }

  /** A second try takes the same names, so it waits for the first to be gone. */
  async settled(key: string): Promise<void> {
    await this.cleaning.get(key);
  }

  cleanUp(
    key: string,
    name: string,
    failure: OperationFailedError,
  ): Promise<void> {
    const work = this.remove(key, name, failure).finally(() =>
      this.cleaning.delete(key),
    );
    this.cleaning.set(key, work);
    return work;
  }

  /**
   * After a creation that failed. What cannot be deleted stays in the journal,
   * and is named here because it goes on costing money. What an earlier run
   * had finished is a server in use, and is left alone.
   */
  private async remove(
    key: string,
    name: string,
    { resources, before, startedAt, method }: OperationFailedError,
  ): Promise<void> {
    let left = resources;
    try {
      const found = await this.module.madeUnder(key);
      const all = [
        ...resources,
        ...found.filter((f) => !resources.some((r) => sameThing(r, f))),
      ];
      left = all.filter(
        (one) =>
          !before.some((b) => sameThing(b, one)) && !isOlder(one, startedAt),
      );
      if (left.length) {
        await this.module.run('resources.delete', `clean/${key}`, {
          resources: left,
        });
      }
      if (left.length === all.length) {
        await this.module.forget(key, method);
      }
    } catch (error) {
      this.logger.error(
        `${name} was not created, and this is still at the provider: ${list(left)}. ${(error as Error).message}`,
      );
    }
  }

  /** A provider that hid a server for too long may have been asked for two. */
  async reportExtras(key: string, name: string, server: Server): Promise<void> {
    try {
      const extra = (await this.module.madeUnder(key)).filter(
        (one) => one.type === 'server' && one.id !== server.id,
      );
      if (extra.length) {
        this.logger.warn(
          `${name} was made more than once. Flui uses ${server.id}; delete ${list(extra)} at the provider.`,
        );
      }
    } catch (error) {
      this.logger.debug(`${name}: ${(error as Error).message}`);
    }
  }
}

/** The provider's clock and this one may differ by a few minutes. */
const CLOCKS_APART_MS = 10 * 60_000;

/** A provider that keeps no date answers the year 1: that is not old. */
const isOlder = ({ createdAt }: Resource, than?: string) => {
  const made = Date.parse(createdAt);
  return !!than && made > 0 && made < Date.parse(than) - CLOCKS_APART_MS;
};

const sameThing = (a: Resource, b: Resource) =>
  a.type === b.type && a.id === b.id;

const list = (resources: Resource[]) =>
  resources.map((r) => `${r.type} ${r.name ?? r.id}`).join(', ') || 'nothing';
