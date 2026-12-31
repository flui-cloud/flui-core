import { Logger } from '@nestjs/common';
import {
  CreateFirewallConfig,
  FirewallCreationResult,
  FirewallDetails,
  FirewallFilters,
  FirewallRule,
  IFirewallProvider,
} from '../interfaces/firewall-provider.interface';
import { Firewall, Rule } from './contract.generated';
import { orNothing, record, savedRef, unpack } from './module-mappers';
import { ModuleLeftovers } from './module-leftovers';
import { ModuleGateway } from './provider-modules';

const CLUSTER_LABEL = 'flui-cluster-id';

/**
 * The firewall a provider keeps in front of its servers, reached through its
 * module. Servers get it by id, when they are made or added to it: a label
 * alone never puts one behind it.
 */
export class ModuleFirewall implements IFirewallProvider {
  private readonly leftovers: ModuleLeftovers;

  constructor(private readonly module: ModuleGateway) {
    this.leftovers = new ModuleLeftovers(
      module,
      new Logger(`${module.descriptor.name} module`),
    );
  }

  async createFirewall(
    config: CreateFirewallConfig,
  ): Promise<FirewallCreationResult> {
    const labels = record(config.labels) ?? {};
    const key = `firewall/${labels[CLUSTER_LABEL] ?? 'none'}/${config.name}`;
    const { value } = await this.leftovers.wholeOrNothing(
      key,
      config.name,
      () =>
        this.module.run('firewalls.create', key, {
          name: config.name,
          location: config.location,
          network: config.networkId ? unpack(config.networkId) : undefined,
          rules: config.rules.map(toRule),
          labels,
        }),
    );
    const firewallId = this.saved(value);
    if (config.applyToServerIds?.length) {
      await this.applyToServers(firewallId, config.applyToServerIds);
    }
    return { firewallId, appliedToServerIds: config.applyToServerIds };
  }

  async getFirewall(firewallId: string): Promise<FirewallDetails | null> {
    const found = await orNothing(
      this.module.call('firewalls.get', { ref: unpack(firewallId) }),
    );
    return found && this.toDetails(found);
  }

  async listFirewalls(filters?: FirewallFilters): Promise<FirewallDetails[]> {
    const { firewalls } = await this.module.call('firewalls.list', {});
    const wanted = {
      ...selected(filters?.labelSelector),
      ...(filters?.clusterId ? { [CLUSTER_LABEL]: filters.clusterId } : {}),
    };
    return firewalls
      .filter(
        ({ name, labels }) =>
          (!filters?.name || name === filters.name) &&
          Object.entries(wanted).every(
            ([key, value]) =>
              key in labels && (value === undefined || labels[key] === value),
          ),
      )
      .map((firewall) => this.toDetails(firewall));
  }

  async updateFirewallRules(
    firewallId: string,
    rules: FirewallRule[],
  ): Promise<void> {
    await this.module.run('firewalls.setRules', `firewall/${firewallId}`, {
      ref: unpack(firewallId),
      rules: rules.map(toRule),
    });
  }

  async deleteFirewall(firewallId: string): Promise<void> {
    const firewall = await this.getFirewall(firewallId);
    if (!firewall) return;
    await this.module.run('firewalls.delete', `firewall/${firewallId}`, {
      ref: unpack(firewallId),
    });
    await this.module.forgetMade(firewall.labels, 'firewalls.create');
  }

  async applyToServers(firewallId: string, serverIds: string[]): Promise<void> {
    await this.module.run('firewalls.attach', `firewall/${firewallId}`, {
      ref: unpack(firewallId),
      servers: serverIds.map(unpack),
    });
  }

  async removeFromServers(
    firewallId: string,
    serverIds: string[],
  ): Promise<void> {
    await this.module.run('firewalls.detach', `firewall/${firewallId}`, {
      ref: unpack(firewallId),
      servers: serverIds.map(unpack),
    });
  }

  private saved(firewall: Firewall): string {
    return savedRef(this.module.descriptor, firewall);
  }

  private toDetails(firewall: Firewall): FirewallDetails {
    return {
      id: this.saved(firewall),
      name: firewall.name,
      labels: firewall.labels,
      rules: firewall.rules.map(fromRule),
      appliedTo: firewall.servers.map((serverId) => ({ serverId })),
    };
  }
}

function toRule(rule: FirewallRule): Rule {
  return {
    description: rule.description,
    direction: rule.direction,
    protocol: rule.protocol,
    port: rule.port,
    peers: (rule.direction === 'in' ? rule.sourceIps : rule.destinationIps) ?? [
      '0.0.0.0/0',
      '::/0',
    ],
  };
}

function fromRule({ peers, ...rule }: Rule): FirewallRule {
  const direction = rule.direction as FirewallRule['direction'];
  return {
    ...rule,
    direction,
    protocol: rule.protocol as FirewallRule['protocol'],
    ...(direction === 'in' ? { sourceIps: peers } : { destinationIps: peers }),
  };
}

/** `a=b,c`: the label `a` with that value, and `c` with any. */
function selected(selector?: string): Record<string, string | undefined> {
  if (!selector) return {};
  return Object.fromEntries(
    selector.split(',').map((part) => {
      const [key, value] = part.trim().split(/==?/);
      return [key, value];
    }),
  );
}
