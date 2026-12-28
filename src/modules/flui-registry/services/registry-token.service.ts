import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { registryRepositoryFor } from '../flui-registry.config';
import { forkImagesOf, previewImagesOf } from '../registry-image';
import { grantRegistryAccess, parseRegistryScopes } from '../registry-scope';
import { FluiRegistryClientService } from './flui-registry-client.service';
import { RegistryCredentialsService } from './registry-credentials.service';
import { RegistrySettingService } from './registry-setting.service';
import { RegistrySigningKeyService } from './registry-signing-key.service';

export interface RegistryTokenRequest {
  username?: string;
  password?: string;
  scope?: string | string[];
  service?: string;
}

export interface RegistryToken {
  token: string;
  expiresIn: number;
  issuedAt: Date;
}

@Injectable()
export class RegistryTokenService {
  constructor(
    private readonly credentials: RegistryCredentialsService,
    private readonly keys: RegistrySigningKeyService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly registry: FluiRegistryClientService,
    private readonly setting: RegistrySettingService,
  ) {}

  private readonly sizes = new Map<string, { bytes: number; at: number }>();

  /**
   * A push is refused once the application's images already fill its share.
   * Checked when the token is asked for, so one push can still land past the
   * line; the per-request ceiling on the route bounds how far.
   */
  private async assertRoomToPush(images: string, quota: number): Promise<void> {
    if (!quota) return;
    const cached = this.sizes.get(images);
    const bytes =
      cached && Date.now() - cached.at < 60_000
        ? cached.bytes
        : await this.registry.repositorySizeBytes(images);
    this.sizes.set(images, { bytes, at: Date.now() });
    const usedMb = Math.ceil(bytes / (1024 * 1024));
    if (usedMb >= quota) {
      throw new ForbiddenException(
        `This application's images take ${usedMb} MB of the ${quota} MB it may use on this instance's registry. Delete old versions before pushing another.`,
      );
    }
  }

  async issue(request: RegistryTokenRequest): Promise<RegistryToken> {
    const config = await this.setting.current();
    if (config.mode !== 'flui') {
      throw new NotFoundException('This instance does not run a registry');
    }
    if (request.service && request.service !== config.service) {
      throw new BadRequestException(`Unknown service "${request.service}"`);
    }
    const credential = await this.credentials.verify(
      request.username,
      request.password,
    );
    const application = credential
      ? await this.applications.findOne({
          where: { id: credential.applicationId, deletedAt: IsNull() },
        })
      : null;
    if (!credential || !application) {
      throw new UnauthorizedException('Invalid registry credentials');
    }

    const asked = parseRegistryScopes(request.scope);
    const forks = forkImagesOf(application.id);
    const ofForks =
      credential.kind === 'preview' &&
      asked.some((scope) => scope.name === registryRepositoryFor(forks));
    const images =
      credential.kind === 'preview'
        ? ofForks
          ? forks
          : previewImagesOf(application.id)
        : application.id;
    const access = grantRegistryAccess(asked, {
      name: registryRepositoryFor(images),
      actions: credential.kind === 'pull' ? ['pull'] : ['pull', 'push'],
    });
    if (access.some((a) => a.actions.includes('push'))) {
      if (ofForks) this.sizes.delete(images);
      await this.assertRoomToPush(
        images,
        ofForks ? config.forkQuotaMb : config.appQuotaMb,
      );
    }
    const expiresIn =
      credential.kind === 'pull'
        ? config.pullTokenSeconds
        : config.pushTokenSeconds;
    const issuedAt = new Date();
    const now = Math.floor(issuedAt.getTime() / 1000);
    const token = await this.keys.sign({
      iss: config.issuer,
      sub: `${credential.kind}:${application.id}`,
      aud: config.service,
      iat: now,
      nbf: now,
      exp: now + expiresIn,
      jti: randomUUID(),
      access,
    });
    return { token, expiresIn, issuedAt };
  }
}
