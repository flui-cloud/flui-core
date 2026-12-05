import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { RELEASE } from '../../../config/release.config';
import { AuditService } from '../../audit/audit.service';
import { BootstrapFilesService } from './bootstrap-files.service';
import { InstallStateService } from './install-state.service';
import { MasterAccessService } from './master-access.service';
import { placeholdersIn } from '../utils/manifest-render.util';
import { confirmRefusal, seenFor } from '../utils/confirmed-values.util';

export interface ConfirmValuesResult {
  clusterId: string;
  /** Recorded, or with `apply` unset, what would be. */
  confirmed: Record<string, string>;
  /** Why each value that is not recorded was refused. */
  refused: Record<string, string>;
  /** What Flui sees on the cluster for each name, to check against. */
  seen: Record<string, string[]>;
  written: boolean;
}

export interface ConfirmActor {
  userId?: string | null;
  email?: string | null;
  actorKind?: string | null;
  actorKeyId?: string | null;
}

/**
 * Values a person vouches for because no file on the master proves them,
 * such as the domain an installation was created with once every manifest
 * naming it was changed. Recorded apart from proven ones, and audited.
 */
@Injectable()
export class ConfirmedValuesService {
  private readonly logger = new Logger(ConfirmedValuesService.name);

  constructor(
    private readonly masters: MasterAccessService,
    private readonly state: InstallStateService,
    private readonly files: BootstrapFilesService,
    private readonly audit: AuditService,
  ) {}

  async confirm(
    values: Record<string, string>,
    options: { clusterId?: string; apply?: boolean } = {},
    actor: ConfirmActor = {},
  ): Promise<ConfirmValuesResult> {
    const access = await this.masters.masterAccess(options.clusterId);
    const record = await this.state.recorded(access.kubeconfig);
    if (!record?.values) {
      throw new BadRequestException(
        'This installation keeps no record of its values yet. Run flui env install-values and apply what it proves before confirming one.',
      );
    }
    const release = await this.files.releaseFiles(
      RELEASE.bootstrapRef,
      [],
      access.kind,
    );
    const placeholders = new Set(
      [...release.files.values()].flatMap((f) => placeholdersIn(f.template)),
    );
    const secretVariables = new Set(
      (await this.files.secrets(RELEASE.bootstrapRef))?.keys() ?? [],
    );

    const confirmed: Record<string, string> = {};
    const refused: Record<string, string> = {};
    for (const [name, value] of Object.entries(values)) {
      const why = confirmRefusal(name, value, {
        placeholders,
        secretVariables,
        record,
      });
      if (why) refused[name] = why;
      else confirmed[name] = value;
    }
    const seen = seenFor(
      Object.keys(values),
      await this.state.candidates(access, {}, secretVariables),
    );

    const names = Object.keys(confirmed);
    const write =
      options.apply === true &&
      names.length > 0 &&
      Object.keys(refused).length === 0;
    if (write) {
      await this.state.confirmValues(access.kubeconfig, confirmed);
      await this.audit.record({
        userId: actor.userId ?? null,
        email: actor.email ?? null,
        actorKind: actor.actorKind ?? null,
        actorKeyId: actor.actorKeyId ?? null,
        action: 'install values confirmed',
        target: {
          clusterId: access.cluster.id,
          values: names.map((n) => `${n}=${confirmed[n]}`).join(', '),
        },
        outcome: 'ok',
        permission: 'platform:update',
        dataAccess: false,
      });
      this.logger.log(
        `Recorded ${names.join(', ')} as confirmed for ${access.cluster.name}`,
      );
    }
    return {
      clusterId: access.cluster.id,
      confirmed,
      refused,
      seen,
      written: write,
    };
  }
}
