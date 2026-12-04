import axios from 'axios';
import * as https from 'node:https';

export const API_PATH = '/api/v1';

export interface AddressProbe {
  /** The installation's public address as it names it; null when nothing answers here. */
  publicAddressAt(apiUrl: string): Promise<{ publicApiUrl?: string } | null>;
  /** Whether this profile's key is accepted at that address. */
  accepts(apiUrl: string): Promise<boolean>;
}

const trimmed = (url: string) => url.trim().replace(/\/+$/, '');

/**
 * The address a profile should use, out of the ones it knows, in order.
 *
 * The first that answers may name the public address the installation is
 * configured on. The profile moves there only once its own key is accepted at
 * it: that is what shows the name leads to this installation, and not merely to
 * one running the same release. Null when none of the candidates answers.
 */
export async function settleApiUrl(
  candidates: Array<string | null | undefined>,
  probe: AddressProbe,
): Promise<string | null> {
  const seen = new Set<string>();
  for (const raw of candidates) {
    const candidate = raw ? trimmed(raw) : '';
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const answer = await probe.publicAddressAt(candidate);
    if (!answer) continue;
    const named = answer.publicApiUrl
      ? `${trimmed(answer.publicApiUrl)}${API_PATH}`
      : undefined;
    if (named && named !== candidate && (await probe.accepts(named))) {
      return named;
    }
    return candidate;
  }
  return null;
}

/**
 * The key only ever travels to an address whose certificate verifies: a name
 * handed over by the installation is not a reason to trust whoever answers it.
 */
export function httpAddressProbe(
  apiKey: string | null,
  timeoutMs = 8000,
): AddressProbe {
  const unverified = new https.Agent({ rejectUnauthorized: false });
  return {
    async publicAddressAt(apiUrl) {
      try {
        const res = await axios.get<{ publicApiUrl?: unknown }>(
          `${apiUrl}/version`,
          { timeout: timeoutMs, httpsAgent: unverified },
        );
        const named = res.data?.publicApiUrl;
        return typeof named === 'string' ? { publicApiUrl: named } : {};
      } catch {
        return null;
      }
    },
    async accepts(apiUrl) {
      if (!apiKey || !apiUrl.startsWith('https://')) return false;
      try {
        await axios.get(`${apiUrl}/auth/me`, {
          timeout: timeoutMs,
          headers: { Authorization: `Bearer ${apiKey}` },
          httpsAgent: new https.Agent({ rejectUnauthorized: true }),
        });
        return true;
      } catch {
        return false;
      }
    },
  };
}
