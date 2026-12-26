import { UserEntity } from '../../auth/entities/user.entity';
import { isPlaceholderEmail } from '../../auth/utils/placeholder-email.util';
import { SandboxTrialDto } from '../dto/sandbox-trial.dto';
import { SandboxTenantEntity } from '../entities/sandbox-tenant.entity';
import {
  SandboxTrialEntity,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { SandboxTrialConfig } from '../sandbox.config';
import { trialView } from './sandbox-trial.rules';

/** One trial as the owner's list shows it: the person, the time, the space. */
export function trialDto(
  trial: SandboxTrialEntity,
  user: Pick<UserEntity, 'email' | 'lastSeenAt'> | null,
  area: SandboxTenantEntity | null,
  changes: number,
  times: Pick<SandboxTrialConfig, 'graceMs' | 'inviteMs'>,
  now: Date,
): SandboxTrialDto {
  const view = trialView(trial, times, now);
  const email = trial.email ?? user?.email ?? null;
  let endNotice: SandboxTrialDto['endNotice'] = null;
  if (trial.state === SandboxTrialState.ENDED) {
    if (trial.endNoticeAt) endNotice = 'sent';
    else
      endNotice =
        email && !isPlaceholderEmail(email) ? 'pending' : 'unreachable';
  }
  return {
    id: trial.id,
    email,
    userId: trial.userId,
    ...view,
    endedAt: trial.endedAt?.toISOString() ?? null,
    invitedAt: trial.invitedAt?.toISOString() ?? null,
    closedAt: trial.closedAt?.toISOString() ?? null,
    note: trial.note,
    remindersSent: trial.remindersSent ?? [],
    endNotice,
    lastSeenAt: user?.lastSeenAt?.toISOString() ?? null,
    area: area?.namespace ?? null,
    areaExpiresAt: area?.expiresAt?.toISOString() ?? null,
    changes,
  };
}
