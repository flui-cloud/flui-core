import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  FLUI_REGISTRY_CONFIG,
  FluiRegistryConfig,
} from '../../flui-registry/flui-registry.config';
import { FluiRegistryClientService } from '../../flui-registry/services/flui-registry-client.service';
import { AppMessagingService } from '../../messaging/services/app-messaging.service';
import { TroubleError } from '../executor/executor-errors';
import { plainly } from '../plain-reason';
import { Remain, RemovalScope, nameOf } from './removal-scope';

/**
 * What applications that are gone keep in services they shared: their messages
 * and their images. Only once none of them runs, or it would write there again.
 */
@Injectable()
export class InstanceBelongingsRemoval {
  private readonly logger = new Logger(InstanceBelongingsRemoval.name);

  constructor(
    private readonly messaging: AppMessagingService,
    private readonly images: FluiRegistryClientService,
    @Inject(FLUI_REGISTRY_CONFIG) private readonly registry: FluiRegistryConfig,
  ) {}

  async clear({
    applications,
    cluster,
    clusterGone,
  }: RemovalScope): Promise<Remain[]> {
    const left: Remain[] = [];
    for (const app of applications) {
      try {
        await this.messaging.forget(app.id, clusterGone);
      } catch (error) {
        left.push({
          kind: 'messages',
          name: nameOf(app),
          where: `the messaging service of ${cluster.name}`,
          reason: plainly(
            this.logger,
            `Messages of ${app.id} not removed`,
            error,
          ),
        });
      }
      if (this.registry.mode !== 'flui' || !app.imageRegistryHost) continue;
      try {
        const tags = await this.images.clearRepository(app.id);
        if (tags.length) {
          throw new TroubleError(
            `They were asked to go and are still there: ${tags.join(', ')}.`,
          );
        }
      } catch (error) {
        left.push({
          kind: 'images',
          name: nameOf(app),
          where: 'the image registry of Flui',
          reason: plainly(
            this.logger,
            `Images of ${app.id} not removed`,
            error,
          ),
        });
      }
    }
    return left;
  }
}
