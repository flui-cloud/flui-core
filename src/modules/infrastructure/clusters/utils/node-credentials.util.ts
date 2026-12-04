/** What a node being created is reached with: an ephemeral key and the certificate Flui's CA signed for it. */
export interface NodeCredential {
  privateKey: string;
  certificate: string;
}

export type NodeCredentials = () => Promise<NodeCredential>;

interface Minted extends NodeCredential {
  expiresAt: Date;
}

/** A certificate is minted again this long before it ends, so no call starts on one about to expire. */
export const RENEW_BEFORE_MS = 2 * 60_000;

/**
 * One certificate for as long as it lasts, minted again only near its end.
 * Every issuance is an audit record, and a creation polls a node every few
 * seconds for many minutes.
 */
export function certificateLease(
  mint: () => Promise<Minted>,
  now: () => number = () => Date.now(),
): NodeCredentials {
  let current: Minted | undefined;
  return async () => {
    if (!current || current.expiresAt.getTime() - now() < RENEW_BEFORE_MS) {
      current = await mint();
    }
    return { privateKey: current.privateKey, certificate: current.certificate };
  };
}
