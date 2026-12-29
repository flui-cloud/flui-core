import { Logger } from '@nestjs/common';
import { Resource, Server } from './contract.generated';
import { OperationFailedError } from './operation-runner';
import { ModuleGateway } from './provider-modules';

/** What a creation left at the provider that nobody uses. */
export class ModuleLeftovers {
  constructor(
    private readonly module: ModuleGateway,
    private readonly logger: Logger,
  ) {}

  /**
   * After a creation that failed. What cannot be deleted stays in the journal,
   * and is named here because it goes on costing money. What an earlier run
   * had finished is a server in use, and is left alone.
   */
  async cleanUp(
    key: string,
    name: string,
    { resources, before, startedAt }: OperationFailedError,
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
        await this.module.forget(key, 'servers.create');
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
