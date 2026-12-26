import {
  FindOptionsWhere,
  In,
  IsNull,
  MoreThan,
  Not,
  Or,
  Repository,
} from 'typeorm';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../entities/sandbox-tenant.entity';
import {
  SandboxTrialEntity,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { SandboxWaitlistEntity } from '../entities/sandbox-waitlist.entity';

export interface SandboxSeats {
  /** Held by a guest, or not yet confirmed gone. */
  occupied: number;
  /** Kept for somebody on the waiting list who was offered one. */
  offered: number;
  /** Kept for an invitation that can still be used, or for an invited guest whose trial runs and who holds no area now. */
  invited: number;
}

export interface SeatRepos {
  tenants: Pick<Repository<SandboxTenantEntity>, 'count' | 'find'>;
  waitlist: Pick<Repository<SandboxWaitlistEntity>, 'count'>;
  trials: Pick<Repository<SandboxTrialEntity>, 'count' | 'find'> | null;
}

/**
 * An area counts until its removal is confirmed: a namespace that is still
 * terminating holds its memory and its volumes. For the person asking, their
 * own area on its way out does not count, or they would wait behind themselves.
 */
export async function seatsTaken(
  repos: SeatRepos,
  inviteMs: number,
  now: Date,
  asking?: string,
): Promise<SandboxSeats> {
  const notTheirs = asking ? { userId: Or(IsNull(), Not(asking)) } : {};
  const held: FindOptionsWhere<SandboxTenantEntity>[] = [
    { state: SandboxTenantState.CLAIMED },
    { state: SandboxTenantState.CLEANING, ...notTheirs },
    {
      state: In([
        SandboxTenantState.FAILED,
        SandboxTenantState.NEEDS_ATTENTION,
      ]),
      claimedAt: Not(IsNull()),
      ...notTheirs,
    },
  ];
  const [occupied, offered, invitations, idle] = await Promise.all([
    repos.tenants.count({ where: held }),
    repos.waitlist.count({ where: { offerExpiresAt: MoreThan(now) } }),
    repos.trials?.count({
      where: {
        state: In([SandboxTrialState.INVITED, SandboxTrialState.WAITING]),
        invitedAt: MoreThan(new Date(now.getTime() - inviteMs)),
      },
    }) ?? 0,
    invitedWithoutArea(repos, held, asking),
  ]);
  return { occupied, offered, invited: invitations + idle };
}

async function invitedWithoutArea(
  { tenants, trials }: SeatRepos,
  held: FindOptionsWhere<SandboxTenantEntity>[],
  asking?: string,
): Promise<number> {
  const running = await trials?.find({
    where: {
      state: SandboxTrialState.ACTIVE,
      invitedAt: Not(IsNull()),
      userId: Not(IsNull()),
    },
    select: { userId: true },
  });
  const people = (running ?? [])
    .map((trial) => trial.userId as string)
    .filter((id) => id !== asking);
  if (people.length === 0) return 0;
  const areas = await tenants.find({
    where: held,
    select: { userId: true },
  });
  const holding = new Set(areas.map((area) => area.userId));
  return people.filter((id) => !holding.has(id)).length;
}
