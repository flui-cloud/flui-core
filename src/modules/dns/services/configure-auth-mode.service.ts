import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { AppManagementService } from '../../applications/services/app-management.service';
import { ConfigureAuthModeDto } from '../dto/configure-auth-mode.dto';
import { ConfigureAuthModeResultDto } from '../dto/configure-auth-mode-result.dto';
import { ApiKeyService } from '../../auth/services/api-key.service';
import { SERVICE_IDENTITY } from '../../auth/constants/service-identities';
import { DashboardConfigService } from '../../platform-updates/web-config/dashboard-config.service';
import {
  LIVE_CONTROL_ORDER,
  liveControlWhere,
} from '../../infrastructure/clusters/utils/live-control-cluster.util';

@Injectable()
export class ConfigureAuthModeService {
  private readonly logger = new Logger(ConfigureAuthModeService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applicationRepository: Repository<ApplicationEntity>,
    private readonly kubernetesService: KubernetesService,
    private readonly encryptionService: EncryptionService,
    private readonly appManagementService: AppManagementService,
    private readonly apiKeyService: ApiKeyService,
    private readonly dashboardConfig: DashboardConfigService,
  ) {}

  async configureAuthMode(
    dto: ConfigureAuthModeDto,
  ): Promise<ConfigureAuthModeResultDto> {
    // Auth config is platform-wide — always targets the control cluster
    const cluster = await this.clusterRepository.findOne({
      where: liveControlWhere(),
      order: LIVE_CONTROL_ORDER,
    });
    if (!cluster) {
      throw new NotFoundException(
        'Control cluster not found. Ensure the cluster is registered in the database.',
      );
    }

    const kubeconfig = await this.getKubeconfig(cluster);

    if (dto.authMode === 'local' && !dto.jwtSecret) {
      throw new BadRequestException(
        'jwtSecret is required when authMode=local',
      );
    }
    if (dto.authMode === 'oidc' && (!dto.oidcIssuer || !dto.oidcClientId)) {
      throw new BadRequestException(
        'oidcIssuer and oidcClientId are required when authMode=oidc',
      );
    }

    const previousAuthMode = await this.readCurrentAuthMode(kubeconfig);

    this.logger.log(
      `Switching platform auth mode: ${previousAuthMode} → ${dto.authMode}`,
    );

    // A fresh key for CLI M2M access (local mode only), never the previous one
    // read back: since decision 76 the table holds the digest, so there is
    // nothing to read back. Rotating is the honest consequence and the safer
    // one — the new value is written into the Secret and returned to the
    // caller in the same breath, and the credential it replaces is revoked
    // rather than left alive alongside it.
    let apiKey: string | undefined;
    if (dto.authMode === 'local') {
      const identity = SERVICE_IDENTITY.CLI_SERVICE_ACCOUNT;
      await this.apiKeyService.revokeByName(identity.keyName);
      const generated = await this.apiKeyService.generateApiKey(
        identity.keyName,
        identity.id,
      );
      apiKey = generated.plaintext;
      this.logger.log('Minted a new CLI service account API key');
    }

    const secretPatched = await this.patchSecret(kubeconfig, dto, apiKey);
    const apiConfigMapPatched = await this.updateApiConfigMap(kubeconfig, dto);
    const webConfigMapPatched = await this.updateWebConfigMap(
      kubeconfig,
      cluster.id,
      dto,
    );

    const fluiApiApp = await this.findApp(cluster.id, 'flui-api');
    const fluiWebApp = await this.findApp(cluster.id, 'flui-web');

    const apiDeploymentRestarted = fluiApiApp
      ? await this.restartViaManagement(fluiApiApp.id)
      : false;
    const webDeploymentRestarted = fluiWebApp
      ? await this.restartViaManagement(fluiWebApp.id)
      : false;

    const result: ConfigureAuthModeResultDto = {
      previousAuthMode,
      newAuthMode: dto.authMode,
      secretPatched,
      apiConfigMapPatched,
      webConfigMapPatched,
      apiDeploymentRestarted,
      webDeploymentRestarted,
      apiKey,
    };

    this.logger.log(
      `Auth mode configuration completed: ${JSON.stringify({ ...result, apiKey: apiKey ? '[hidden]' : undefined })}`,
    );

    return result;
  }

  private async readCurrentAuthMode(kubeconfig: string): Promise<string> {
    try {
      const configMap = await this.kubernetesService.getResource(
        kubeconfig,
        'ConfigMap',
        'flui-api-config',
        'flui-system',
      );
      const cmBody = configMap?.body ?? configMap;
      return cmBody?.data?.['AUTH_MODE'] ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private async patchSecret(
    kubeconfig: string,
    dto: ConfigureAuthModeDto,
    apiKey?: string,
  ): Promise<boolean> {
    try {
      const secretData: Record<string, string> = {};

      if (dto.authMode === 'local') {
        secretData['JWT_SECRET'] = dto.jwtSecret;
        if (dto.adminEmail) secretData['ADMIN_EMAIL'] = dto.adminEmail;
        if (dto.adminPassword) secretData['ADMIN_PASSWORD'] = dto.adminPassword;
        if (apiKey) secretData['FLUI_API_KEY'] = apiKey;
      } else {
        secretData['OIDC_AUDIENCE'] = dto.oidcClientId;
      }

      await this.kubernetesService.patchSecret(
        kubeconfig,
        'flui-system',
        'flui-secrets',
        secretData,
      );
      this.logger.log(`flui-secrets patched for authMode=${dto.authMode}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to patch flui-secrets: ${err.message}`);
      return false;
    }
  }

  private async updateApiConfigMap(
    kubeconfig: string,
    dto: ConfigureAuthModeDto,
  ): Promise<boolean> {
    try {
      const configMap = await this.kubernetesService.getResource(
        kubeconfig,
        'ConfigMap',
        'flui-api-config',
        'flui-system',
      );

      if (!configMap) {
        this.logger.warn(
          'flui-api-config ConfigMap not found, skipping update',
        );
        return false;
      }

      await this.kubernetesService.patchConfigMapData(
        kubeconfig,
        'flui-api-config',
        'flui-system',
        {
          AUTH_MODE: dto.authMode,
          OIDC_ISSUER: dto.authMode === 'oidc' ? (dto.oidcIssuer ?? '') : '',
          // Stable in-cluster URL avoids TLS validation against app endpoints.
          OIDC_JWKS_URI:
            dto.authMode === 'oidc'
              ? 'http://zitadel.flui-system.svc.cluster.local:8080/oauth/v2/keys'
              : '',
          ZITADEL_ISSUER: null,
          ZITADEL_JWKS_URI: null,
        },
      );
      this.logger.log(
        `flui-api-config ConfigMap updated: AUTH_MODE=${dto.authMode}`,
      );
      return true;
    } catch (err) {
      this.logger.error(
        `Failed to update flui-api-config ConfigMap: ${err.message}`,
      );
      return false;
    }
  }

  private async updateWebConfigMap(
    kubeconfig: string,
    clusterId: string,
    dto: ConfigureAuthModeDto,
  ): Promise<boolean> {
    try {
      const update = await this.dashboardConfig.update(
        kubeconfig,
        clusterId,
        (config) => {
          config.authMode = dto.authMode;
          config.oidcIssuer =
            dto.authMode === 'oidc' ? (dto.oidcIssuer ?? '') : '';
          config.oidcClientId =
            dto.authMode === 'oidc' ? (dto.oidcClientId ?? '') : '';
        },
      );
      if (!update) {
        this.logger.warn(
          'flui-web-config ConfigMap not found, skipping update',
        );
        return false;
      }
      this.logger.log(
        `flui-web-config ConfigMap updated: authMode=${dto.authMode} (master manifest: ${update.declared})`,
      );
      return true;
    } catch (err) {
      this.logger.error(
        `Failed to update flui-web-config ConfigMap: ${err.message}`,
      );
      return false;
    }
  }

  private async findApp(
    clusterId: string,
    slug: string,
  ): Promise<ApplicationEntity | null> {
    const app = await this.applicationRepository.findOne({
      where: { clusterId, slug },
    });
    if (!app) {
      this.logger.warn(
        `Application "${slug}" not found in control cluster — restart skipped`,
      );
    }
    return app;
  }

  private async restartViaManagement(applicationId: string): Promise<boolean> {
    try {
      await this.appManagementService.restartDeployment(applicationId);
      this.logger.log(
        `Deployment restart triggered for application ${applicationId}`,
      );
      return true;
    } catch (err) {
      this.logger.error(
        `Failed to restart deployment for application ${applicationId}: ${err.message}`,
      );
      return false;
    }
  }

  private async getKubeconfig(cluster: ClusterEntity): Promise<string> {
    if (!cluster.kubeconfigEncrypted) {
      throw new BadRequestException(
        `Control cluster ${cluster.id} has no kubeconfig stored`,
      );
    }
    const kubeconfig = this.encryptionService.decrypt(
      cluster.kubeconfigEncrypted,
    );
    return this.kubernetesService.patchKubeconfigServer(kubeconfig);
  }
}
