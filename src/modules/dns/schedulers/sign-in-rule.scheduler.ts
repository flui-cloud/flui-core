import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { apiVersionForKind } from '../../infrastructure/shared/utils/kube-api-version.util';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { describeError } from '../../shared/utils/error.util';

const RULES = 'flui-resource-type in (gateway-middleware,internal-forwardauth)';
const CREDENTIAL_HEADER = 'Authorization';

interface SignInRule {
  metadata: { name: string; namespace: string; resourceVersion?: string };
  spec?: { forwardAuth?: { authResponseHeaders?: string[] } };
}

/**
 * Routes published by an earlier version keep the rule they were published
 * with, which lets the credential that opened the route reach the application.
 * Every run looks again instead of remembering it is done: a cluster that does
 * not answer gives the same empty list as one with nothing to change.
 */
@Injectable()
export class SignInRuleScheduler {
  private readonly logger = new Logger(SignInRuleScheduler.name);
  private running = false;

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const clusters = await this.clusters.find({
        where: { status: ClusterStatus.READY },
        select: { id: true, name: true, kubeconfigEncrypted: true },
      });
      await Promise.all(
        clusters.map((cluster) =>
          this.repair(cluster).catch((err: unknown) =>
            this.logger.warn(
              `[sign-in] rules of ${cluster.name} not checked: ${describeError(err)}`,
            ),
          ),
        ),
      );
    } finally {
      this.running = false;
    }
  }

  private async repair(
    cluster: Pick<ClusterEntity, 'name' | 'kubeconfigEncrypted'>,
  ): Promise<void> {
    if (!cluster.kubeconfigEncrypted) return;
    const kubeconfig = this.kubernetes.patchKubeconfigServer(
      this.encryption.decrypt(cluster.kubeconfigEncrypted),
    );
    const rules: SignInRule[] =
      await this.kubernetes.listResourcesByLabelEverywhere(
        kubeconfig,
        'Middleware',
        RULES,
      );
    for (const { metadata, spec } of rules) {
      if (!spec?.forwardAuth) continue;
      const headers = spec.forwardAuth.authResponseHeaders ?? [];
      if (
        headers.some((h) => h.toLowerCase() === CREDENTIAL_HEADER.toLowerCase())
      )
        continue;
      const { name, namespace, resourceVersion } = metadata;
      try {
        // A merge patch replaces the list whole; the version read with it makes
        // the cluster refuse the write if the rule changed in between.
        await this.kubernetes.mergePatchObject(kubeconfig, {
          apiVersion: apiVersionForKind('Middleware'),
          kind: 'Middleware',
          metadata: { name, namespace, resourceVersion },
          spec: {
            forwardAuth: {
              authResponseHeaders: [...headers, CREDENTIAL_HEADER],
            },
          },
        });
        this.logger.log(
          `[sign-in] ${cluster.name}: rule ${namespace}/${name} now keeps the caller's credential from the application`,
        );
      } catch (err) {
        this.logger.warn(
          `[sign-in] ${cluster.name}: rule ${namespace}/${name} left for the next run: ${describeError(err)}`,
        );
      }
    }
  }
}
