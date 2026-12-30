const DNS_LEFT = 'dnsRecordsLeft';

type Metadata = Record<string, string> | null | undefined;

/** Names whose DNS record could not be removed, kept on the row of an application that goes without them. */
export function dnsLeftOf(app: { metadata?: Metadata }): string[] {
  return app.metadata?.[DNS_LEFT]?.split(' ') ?? [];
}

export function withDnsLeft(
  metadata: Metadata,
  names: string[],
): Record<string, string> {
  return {
    ...metadata,
    [DNS_LEFT]: [...new Set([...dnsLeftOf({ metadata }), ...names])].join(' '),
  };
}
