import { Injectable, Logger } from '@nestjs/common';
import { dump as dumpYaml, loadAll as loadAllYaml } from 'js-yaml';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { ManifestMasterService } from '../services/manifest-master.service';
import { MasterAccessService } from '../services/master-access.service';

export const WEB_CONFIG_MAP = 'flui-web-config';
export const WEB_CONFIG_NAMESPACE = 'flui-system';
export const WEB_CONFIG_FILE = '12-flui-web-config.yaml';
const CONFIG_KEY = 'config.json';
const LEGACY_KEYS = ['apiUrl', 'authUrl'];

export type WebConfig = Record<string, string>;

export type WebConfigDeclaration =
  /** The master file now carries this configuration. */
  | 'written'
  /** It already did. */
  | 'already'
  /** The master has no such file, so no restart can bring an older one back. */
  | 'undeclared'
  /** The file could not be rewritten; the live change stands. */
  | 'failed';

export interface WebConfigUpdate {
  config: WebConfig;
  declared: WebConfigDeclaration;
  reason?: string;
}

interface ManifestDoc {
  kind?: string;
  metadata?: { name?: string };
  data?: Record<string, string>;
}

export function parseWebConfig(raw: string | undefined): WebConfig {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as WebConfig) : {};
  } catch {
    return {};
  }
}

export function serializeWebConfig(config: WebConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * The master file with its ConfigMap carrying this configuration, everything
 * else in it untouched: `'same'` when it already does, null when the file
 * holds no such ConfigMap.
 */
export function withWebConfig(
  file: string,
  json: string,
): string | 'same' | null {
  const docs = loadAllYaml(file).filter(
    (d): d is ManifestDoc => !!d && typeof d === 'object',
  );
  const target = docs.find(
    (d) => d.kind === 'ConfigMap' && d.metadata?.name === WEB_CONFIG_MAP,
  );
  if (!target) return null;
  if (target.data?.[CONFIG_KEY] === json) return 'same';
  target.data = { ...target.data, [CONFIG_KEY]: json };
  return docs.map((d) => dumpYaml(d, { lineWidth: -1 })).join('---\n');
}

/**
 * The dashboard's runtime configuration, changed on the cluster and on the
 * master file k3s recreates it from, so a restart cannot hand back an older one.
 */
@Injectable()
export class DashboardConfigService {
  private readonly logger = new Logger(DashboardConfigService.name);

  constructor(
    private readonly kubernetesService: KubernetesService,
    private readonly master: ManifestMasterService,
    private readonly masterAccess: MasterAccessService,
  ) {}

  /** Null when the cluster has no dashboard configuration to change. */
  async update(
    kubeconfig: string,
    clusterId: string,
    change: (config: WebConfig) => void,
  ): Promise<WebConfigUpdate | null> {
    const body = await this.liveConfigMap(kubeconfig);
    if (!body) return null;

    const config = parseWebConfig(body.data?.[CONFIG_KEY]);
    change(config);
    for (const key of LEGACY_KEYS) delete config[key];
    const json = serializeWebConfig(config);

    await this.kubernetesService.patchConfigMapData(
      kubeconfig,
      WEB_CONFIG_MAP,
      WEB_CONFIG_NAMESPACE,
      { [CONFIG_KEY]: json },
    );
    return { config, ...(await this.declare(clusterId, json)) };
  }

  /**
   * Writes the configuration the dashboard runs with into the master file,
   * exactly as it stands and without touching the cluster. Null when the
   * cluster has no dashboard configuration.
   */
  async declareLive(
    kubeconfig: string,
    clusterId: string,
  ): Promise<Omit<WebConfigUpdate, 'config'> | null> {
    const json = (await this.liveConfigMap(kubeconfig))?.data?.[CONFIG_KEY];
    if (!json) return null;
    return this.declare(clusterId, json);
  }

  private async liveConfigMap(
    kubeconfig: string,
  ): Promise<{ data?: Record<string, string> } | null> {
    const live = await this.kubernetesService.getResource(
      kubeconfig,
      'ConfigMap',
      WEB_CONFIG_MAP,
      WEB_CONFIG_NAMESPACE,
    );
    return live?.body ?? live ?? null;
  }

  private async declare(
    clusterId: string,
    json: string,
  ): Promise<Pick<WebConfigUpdate, 'declared' | 'reason'>> {
    try {
      const access = await this.masterAccess.masterAccess(clusterId);
      const held = (await this.master.read(access.kubeconfig, access.node)).get(
        WEB_CONFIG_FILE,
      );
      if (!held) return { declared: 'undeclared' };
      if (held.content === undefined) {
        return {
          declared: 'failed',
          reason: `${WEB_CONFIG_FILE} could not be read from the master`,
        };
      }
      const content = withWebConfig(held.content, json);
      if (content === null) {
        return {
          declared: 'failed',
          reason: `${WEB_CONFIG_FILE} holds no ${WEB_CONFIG_MAP} ConfigMap`,
        };
      }
      if (content === 'same') return { declared: 'already' };
      await this.master.write(
        access.kubeconfig,
        access.node,
        `web-config-${Date.now()}`,
        [{ name: WEB_CONFIG_FILE, content, expectCurrentSha: held.sha }],
      );
      return { declared: 'written' };
    } catch (error) {
      const reason = (error as Error).message;
      this.logger.warn(
        `The dashboard configuration changed on the cluster, but ${WEB_CONFIG_FILE} on the master still holds the previous one: ${reason}`,
      );
      return { declared: 'failed', reason };
    }
  }
}
