/** The cluster could not be cleared of an address, so it may still answer on it. */
export class EndpointStillServedError extends Error {
  constructor(fqdn: string, reason: string) {
    super(`${fqdn} could not be removed from its cluster: ${reason}`);
    this.name = 'EndpointStillServedError';
  }
}
