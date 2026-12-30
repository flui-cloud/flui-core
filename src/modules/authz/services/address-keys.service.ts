import {
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { opensToAnybody } from '../../stacks/core/instance-settings.core';
import { isWanted } from '../../stacks/core/stack-instance-state.core';
import { StackInstancesService } from '../../stacks/executor/stack-instances.service';
import { AddressKeyDto, AddressKeysDto } from '../dto/address-keys.dto';
import { GatewayAuthzService } from './gateway-authz.service';
import { GatewaySsoService } from './gateway-sso.service';

export interface AskedBy {
  /** The API key the request came with. */
  keyId?: string;
  agent?: boolean;
}

const NEEDS_NONE = 'It is open to anybody: no cookie is needed.';

/** What opens the addresses of a temporary instance to something that is not a browser. */
@Injectable()
export class AddressKeysService {
  constructor(
    @InjectRepository(AppEndpointEntity)
    private readonly endpoints: Repository<AppEndpointEntity>,
    private readonly instances: StackInstancesService,
    private readonly signIn: GatewaySsoService,
    private readonly authz: GatewayAuthzService,
  ) {}

  async of(
    user: AuthenticatedUser,
    projectId: string,
    instanceId: string,
    { keyId, agent }: AskedBy = {},
  ): Promise<AddressKeysDto> {
    const { instance } = await this.instances.get(user, projectId, instanceId);
    if (!isWanted(instance.state)) return { keys: [] };
    if (instance.expiresAt <= new Date()) {
      throw new ConflictException(
        'This temporary instance is past its end and is about to be removed.',
      );
    }
    const published = await this.endpoints.find({
      where: {
        application: { stackInstanceId: instance.id },
        lastReconciliationAt: Not(IsNull()),
        closedAt: IsNull(),
      },
      relations: ['application'],
      order: { createdAt: 'ASC' },
    });
    if (agent && published.length) {
      await this.authz.assertAgentMay(published[0].application.id);
    }
    const keys: AddressKeyDto[] = [];
    for (const endpoint of published) {
      const { id, fqdn, routePath, application } = endpoint;
      keys.push({
        component: application.componentName ?? application.slug,
        url: `https://${fqdn}${routePath === '/' ? '' : routePath}`,
        ...(opensToAnybody(instance) && !endpoint.gatewayConfig?.auth?.sso
          ? { cookie: null, until: null, reason: NEEDS_NONE }
          : await this.keyOf(user, id, {
              keyId,
              agent,
              until: instance.expiresAt,
            })),
      });
    }
    return { keys };
  }

  private async keyOf(
    user: AuthenticatedUser,
    endpointId: string,
    asked: AskedBy & { until: Date },
  ): Promise<Pick<AddressKeyDto, 'cookie' | 'until' | 'reason'>> {
    try {
      return {
        ...(await this.signIn.addressKey(user, endpointId, asked)),
        reason: null,
      };
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
      return { cookie: null, until: null, reason: error.message };
    }
  }
}
