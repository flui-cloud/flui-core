import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * A provider arrives with its module, and nothing else in Flui names it. What
 * already names one is listed here with how many times it does. The list only
 * gets shorter: ask the provider's description for what differs instead.
 */
const ROOT = join(__dirname, '..', '..', '..');

const NAMED =
  /(['"`])(?:hetzner|scaleway|ovh|contabo|vultr|proxmox|oracle)\1|CloudProvider\.(?:HETZNER|SCALEWAY|OVH|CONTABO)\b/gi;

/** Where a provider is allowed to be itself. */
const OWN_CODE = [
  /^src\/modules\/providers\/implementations\//,
  /^src\/modules\/providers\/services\/(?:hetzner|scaleway|ovh|contabo)/,
  /^src\/migrations\//,
  /\/testing\//,
  /\/stand-in\//,
  /\.spec\.ts$/,
];

const NAMING: Record<string, number> = {
  'cli/src/cli-providers.module.ts': 7,
  'cli/src/commands/backup/platform/download.ts': 1,
  'cli/src/commands/config/set.ts': 3,
  'cli/src/commands/dns/replica/add.ts': 2,
  'cli/src/commands/env/create.ts': 15,
  'cli/src/commands/env/orphan-volumes.ts': 4,
  'cli/src/commands/env/scrub.ts': 4,
  'cli/src/commands/env/update-firewall.ts': 4,
  'cli/src/commands/registry/storage/connect.ts': 3,
  'cli/src/commands/server-types/list.ts': 3,
  'cli/src/config/defaults.ts': 4,
  'cli/src/config/key-router.ts': 5,
  'cli/src/config/provider-map.ts': 3,
  'cli/src/lib/bucket-storage-keys.ts': 2,
  'cli/src/lib/cli-credential-provider.service.ts': 7,
  'cli/src/lib/dns-client.ts': 2,
  'cli/src/lib/domain-install.ts': 2,
  'cli/src/lib/platform-backup-objects.ts': 4,
  'cli/src/lib/prompts.ts': 10,
  'cli/src/lib/provider-credential-schemas.ts': 6,
  'cli/src/lib/provider-keys.ts': 3,
  'cli/src/lib/provider-refusal.ts': 2,
  'cli/src/lib/repositories/cli-firewall.repository.ts': 4,
  'cli/src/lib/services/vnet-provisioning.service.ts': 6,
  'cli/src/services/cli-cluster-creator.service.ts': 11,
  'cli/src/services/cli-clusters.service.ts': 3,
  'cli/src/services/cli-k3s-script.service.ts': 2,
  'src/modules/access/access.controller.ts': 1,
  'src/modules/access/dto/api-token.dto.ts': 1,
  'src/modules/access/dto/create-api-token.dto.ts': 1,
  'src/modules/access/dto/create-bearer-token.dto.ts': 1,
  'src/modules/access/dto/create-ssh-key.dto.ts': 1,
  'src/modules/access/dto/refresh-token.dto.ts': 1,
  'src/modules/access/dto/update-ssh-key.dto.ts': 2,
  'src/modules/access/entities/ssh-key.entity.ts': 2,
  'src/modules/access/providers/hetzner-ssh-provider.service.ts': 1,
  'src/modules/access/providers/ssh-provider.factory.ts': 2,
  'src/modules/access/services/bearerToken.service.ts': 4,
  'src/modules/applications/services/volume-backup-destination.service.ts': 2,
  'src/modules/assistant/dto/assistant-recommendations.dto.ts': 3,
  'src/modules/auth/seeders/bootstrap.seeder.ts': 3,
  'src/modules/backups/processors/replicate-backup.processor.ts': 1,
  'src/modules/backups/services/billing-estimator.service.ts': 1,
  'src/modules/dns/services/cluster-dns-zone.service.ts': 2,
  'src/modules/dns/services/dns-key.service.ts': 2,
  'src/modules/flui-registry/controllers/registry-storage.controller.ts': 1,
  'src/modules/flui-registry/provisioners/scaleway-registry-storage.provisioner.ts': 1,
  'src/modules/infrastructure/clusters/costs/provider-billing.ts': 3,
  'src/modules/infrastructure/clusters/dto/cluster-billing.dto.ts': 1,
  'src/modules/infrastructure/clusters/dto/cluster-response.dto.ts': 1,
  'src/modules/infrastructure/clusters/dto/costs.dto.ts': 1,
  'src/modules/infrastructure/clusters/dto/create-cluster.dto.ts': 1,
  'src/modules/infrastructure/clusters/processors/cluster-queue.processor.ts': 1,
  'src/modules/infrastructure/clusters/services/cluster-billing.service.ts': 2,
  'src/modules/infrastructure/clusters/services/cluster-node-scaling.service.ts': 3,
  'src/modules/infrastructure/clusters/services/node-access-recovery.service.ts': 6,
  'src/modules/infrastructure/clusters/services/orphan-volumes.service.ts': 2,
  'src/modules/infrastructure/clusters/utils/provider-name.ts': 2,
  'src/modules/infrastructure/scaling/catalogue/dto/shape-catalogue.dto.ts': 1,
  'src/modules/infrastructure/scaling/dto/scaling-response.dto.ts': 1,
  'src/modules/infrastructure/servers/dto/create-server.dto.ts': 1,
  'src/modules/infrastructure/servers/servers.controller.ts': 3,
  'src/modules/infrastructure/vnets/dto/create-vnet.dto.ts': 1,
  'src/modules/instances/dto/provider-error.dto.ts': 1,
  'src/modules/mail/services/mail-credentials.service.ts': 2,
  'src/modules/management/dto/pricing-response.dto.ts': 1,
  'src/modules/mcp/tools/credential-handover.tools.ts': 3,
  'src/modules/mcp/tools/infrastructure-operations.tools.ts': 8,
  'src/modules/observability/services/traffic-watch.config.ts': 2,
  'src/modules/providers/controllers/provider-firewalls.controller.ts': 3,
  'src/modules/providers/core/offered-providers.ts': 3,
  'src/modules/providers/data/region-coordinates.ts': 4,
  'src/modules/providers/dto/provider-schema.dto.ts': 1,
  'src/modules/providers/enums/cloud-provider.enum.ts': 4,
  'src/modules/providers/enums/dns-provider.enum.ts': 2,
  'src/modules/providers/object-storage-keys/storage-key-pair.ts': 2,
  'src/modules/providers/providers.module.ts': 21,
  'src/modules/providers/services/acme-certificate.service.ts': 2,
  'src/modules/sandbox/dto/sandbox-space.dto.ts': 1,
  'src/modules/sandbox/services/sandbox-space.service.ts': 4,
  'src/modules/storage/utils/storage-cloud-family.ts': 3,
  'src/modules/topology/dto/topology-cluster.dto.ts': 1,
  'src/modules/topology/dto/topology-server.dto.ts': 1,
};

function* sources(folder: string): Generator<string> {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) yield* sources(path);
    else if (entry.name.endsWith('.ts')) yield path;
  }
}

function naming(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const folder of ['src', 'cli/src']) {
    for (const path of sources(join(ROOT, folder))) {
      const name = relative(ROOT, path);
      if (OWN_CODE.some((own) => own.test(name))) continue;
      const times = readFileSync(path, 'utf8').match(NAMED)?.length ?? 0;
      if (times) found[name] = times;
    }
  }
  return found;
}

describe('shared code and the names of providers', () => {
  it('names them nowhere new, and drops from the list what no longer does', () => {
    expect(naming()).toEqual(NAMING);
  });
});
