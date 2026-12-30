import { FirewallRuleDto } from '../../../providers/dto/firewall.dto';

const OWN_NETWORK = 'flui:required:own-network';

/**
 * Some providers hold the firewall between the servers of one network too:
 * without these the nodes of a cluster would not reach each other.
 */
export function openToOwnNetwork(
  rules: FirewallRuleDto[],
  range: string | null,
): FirewallRuleDto[] {
  if (!range) return rules;
  return [
    ...rules.filter((rule) => !rule.description?.startsWith(OWN_NETWORK)),
    ...(['tcp', 'udp', 'icmp'] as const).map(
      (protocol): FirewallRuleDto => ({
        description: `${OWN_NETWORK}:${protocol}`,
        direction: 'in',
        protocol,
        sourceIps: [range],
      }),
    ),
  ];
}
