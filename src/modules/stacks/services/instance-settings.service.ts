import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import {
  ceilingWithholds,
  hasApplicationLimits,
} from '../../auth/utils/credential-ceiling.util';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../../iam/interfaces/policy-engine.interface';
import { principalFromUser } from '../../iam/interfaces/iam.types';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { EgressPolicyService } from '../../infrastructure/egress/egress-policy.service';
import {
  asRange,
  isPrivate,
  isRange,
  neverListed,
} from '../../infrastructure/egress/listed-addresses.core';
import {
  formatIp,
  parseCidr,
} from '../../infrastructure/networking/wireguard-address-pool';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  InstanceDefaults,
  InstanceNetwork,
  InstanceSettings,
  keptIn,
  networkNow,
  opensToAnybody,
  opensUnasked,
  sameNetwork,
  inWords,
  usedThrough,
} from '../core/instance-settings.core';
import type {
  StackInstanceEntity,
  StackInstanceOrigin,
} from '../entities/stack-instance.entity';
import {
  STACK_INSTANCE_NETWORK_CODE,
  STACK_INSTANCE_OPEN_CODE,
  stackConflict,
} from '../stack-errors';
import { type CopyNote, noteOf } from '../core/copy-notes.core';

export interface AskedSettings {
  network?: InstanceNetwork;
  signIn?: boolean;
}

export interface SettingsRequest {
  clusterId: string;
  asked: AskedSettings;
  /** What its stack says when nobody asks. */
  defaults: InstanceDefaults | null;
  via: StackInstanceOrigin['via'];
  realData: boolean;
  fork: boolean;
  carriesKeys: boolean;
  /** What it uses together with its stack, as `sharedThrough` says it. */
  shares: string[];
}

export const OPEN_NEEDS_A_PERSON =
  'This key is limited to temporary instances, so it cannot make one that anybody can open without a sign-in. A person has to ask for it.';

/** Why the one there is already is not what is asked for now, or null. What nobody said is no difference. */
export function madeOtherwise(
  instance: StackInstanceEntity,
  { network, signIn }: AskedSettings,
): { code: string; message: string } | null {
  const there = `There is an instance for this key already (${instance.code})`;
  const settled =
    'That is fixed when one is made: remove it first, use another key, or leave it out to get that one back.';
  if (network && !sameNetwork(networkNow(instance), network)) {
    return {
      code: STACK_INSTANCE_NETWORK_CODE,
      message: `${there}, with another network. ${settled}`,
    };
  }
  const open = opensToAnybody(instance);
  if (signIn != null && signIn === open) {
    return {
      code: STACK_INSTANCE_OPEN_CODE,
      message: `${there}, whose addresses ${open ? 'anybody can open' : 'ask for a sign-in'}. ${settled}`,
    };
  }
  return null;
}

export function assertMadeSo(
  instance: StackInstanceEntity,
  asked: AskedSettings,
): void {
  const other = madeOtherwise(instance, asked);
  if (other) throw stackConflict(other.code, other.message);
}

/** What a temporary instance is made with. Asked before anything is recorded, and refused rather than changed. */
@Injectable()
export class InstanceSettingsService {
  constructor(
    private readonly egress: EgressPolicyService,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
  ) {}

  /** Undefined when nothing was chosen, neither here nor on the stack. */
  async resolve(
    user: AuthenticatedUser,
    { asked, defaults, via, clusterId, shares, ...what }: SettingsRequest,
  ): Promise<{ settings?: InstanceSettings; noted: CopyNote[] }> {
    const why = keptIn(what);
    if (why) return this.closedBecause(why, asked, defaults, what);
    const open =
      asked.signIn === false ||
      (asked.signIn == null && opensUnasked(defaults, shares));
    if (open) {
      if (user.temporaryInstancesOnly) {
        throw new ForbiddenException(OPEN_NEEDS_A_PERSON);
      }
      if (via === 'mcp' && asked.signIn == null) {
        throw stackConflict(
          STACK_INSTANCE_OPEN_CODE,
          'The temporary instances of this stack are open to anybody, without a sign-in, when nobody says otherwise. An agent has to say which it wants: signIn true, or signIn false, which a person confirms.',
        );
      }
    }
    const network = asked.network ?? defaults?.network;
    const settings: InstanceSettings = {
      ...(network
        ? { network: await this.checked(user, network, clusterId) }
        : {}),
      ...(open
        ? {
            signIn: false as const,
            ...(shares.length ? { through: shares } : {}),
          }
        : {}),
    };
    const kept = !open && asked.signIn == null && defaults?.signIn === false;
    return {
      ...(Object.keys(settings).length ? { settings } : {}),
      noted: [
        ...(open && shares.length
          ? [noteOf('used_by_anybody', usedThrough(shares))]
          : []),
        ...(kept
          ? [
              noteOf(
                'used_by_who_signs_in',
                `Its addresses ask for a sign-in, unlike those of the others of this stack: whoever signs in and opens it uses ${inWords(shares)} through it. To have it open all the same, ask for it with \`signIn\` false.`,
              ),
            ]
          : []),
      ],
    };
  }

  /** The list, written one way, or why it cannot be one. */
  async checked(
    user: AuthenticatedUser,
    { mode, addresses = [] }: InstanceNetwork,
    clusterId: string,
  ): Promise<InstanceNetwork> {
    if (mode !== 'listed') {
      if (!addresses.length) return { mode };
      throw new BadRequestException(
        'Addresses go only with the network `listed`.',
      );
    }
    if (!addresses.length) {
      throw new BadRequestException(
        'The network `listed` takes at least one address, with its ports.',
      );
    }
    const listed = addresses.map(({ address, ports }) => ({
      address: rangeOf(address),
      ports: ports.map(({ port, protocol }) => ({ port, protocol })),
    }));
    const closed = await this.egress.closedOn(clusterId);
    for (const one of listed) {
      const why = neverListed(one, closed);
      if (why) throw refused(why);
      if (isPrivate(one.address) && !(await this.manages(user, clusterId))) {
        throw refused(
          `${one.address} is, or takes in, a private address. Only somebody who manages this cluster can let a temporary instance reach one.`,
        );
      }
    }
    return { mode, addresses: listed };
  }

  /** The cluster itself, not what a project was given on it. */
  private async manages(
    user: AuthenticatedUser,
    clusterId: string,
  ): Promise<boolean> {
    if (
      ceilingWithholds(user, IAM_PERMISSION.CLUSTER_MANAGE) ||
      hasApplicationLimits(user)
    ) {
      return false;
    }
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    return this.policy.check(
      principalFromUser(user),
      IAM_PERMISSION.CLUSTER_MANAGE,
      { clusterId, clusterName: cluster?.name, provider: cluster?.provider },
    );
  }

  private closedBecause(
    why: string,
    { network, signIn }: AskedSettings,
    defaults: InstanceDefaults | null,
    { realData, fork }: { realData: boolean; fork: boolean },
  ): { settings?: InstanceSettings; noted: CopyNote[] } {
    if (network && network.mode !== 'closed') {
      throw refused(
        `Because ${why}, this temporary instance is only made with its network closed. Ask for it closed, or leave the network out.`,
      );
    }
    if (signIn === false) {
      throw stackConflict(
        STACK_INSTANCE_OPEN_CODE,
        `Because ${why}, this temporary instance is never opened without a sign-in.`,
      );
    }
    const usual = defaults?.network;
    return {
      // Real data and forks close it by themselves, as they always did.
      ...(network || (!realData && !fork)
        ? { settings: { network: { mode: 'closed' as const } } }
        : {}),
      noted: [
        ...(!network && usual && usual.mode !== 'closed'
          ? [
              noteOf(
                'network_closed',
                `Because ${why}, its network is closed, and not as this stack has it for the others.`,
              ),
            ]
          : []),
        ...(signIn == null && defaults?.signIn === false
          ? [
              noteOf(
                'asks_sign_in',
                `Because ${why}, its addresses ask for a sign-in, unlike those of the others of this stack.`,
              ),
            ]
          : []),
      ],
    };
  }
}

const refused = (message: string) =>
  stackConflict(STACK_INSTANCE_NETWORK_CODE, message);

function rangeOf(address: string): string {
  const range = asRange(address.trim());
  if (!isRange(range)) {
    throw refused(
      `"${address}" is not an IPv4 address or a range of them, as 198.51.100.7 or 198.51.100.0/24. A name cannot be listed, because what it leads to changes.`,
    );
  }
  const { base, prefix } = parseCidr(range);
  const start = `${formatIp(base)}/${prefix}`;
  if (start !== range) {
    throw refused(`"${address}" is not the start of a range. Write ${start}.`);
  }
  return range;
}
