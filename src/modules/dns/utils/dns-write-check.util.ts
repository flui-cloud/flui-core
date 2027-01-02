import { randomBytes } from 'node:crypto';
import {
  DnsRecordType,
  IDnsProvider,
} from '../../providers/interfaces/dns-provider.interface';
import { ModuleCallError } from '../../providers/module-host/module-error';
import { errorText } from '../../shared/utils/error.util';

const DELETE_ATTEMPTS = 3;
// Already quoted: some providers store a TXT value that way, and only find a
// record again under the exact value they stored.
const VALUE = '"flui-check"';

const DENIED = new Set<string>([
  'invalid_credentials',
  'permission_denied',
  'access_blocked',
]);
const REFUSED = new Set<string>([
  ...DENIED,
  'quota',
  'not_found',
  'conflict',
  'rate_limited',
  'invalid_request',
  'not_supported',
]);

const statusOf = (err: unknown) =>
  (err as { response?: { status?: number } })?.response?.status;

/** The provider answered, and said no: nothing was changed. */
function isRefusal(err: unknown): boolean {
  if (err instanceof ModuleCallError) return REFUSED.has(err.code);
  const status = statusOf(err);
  return status !== undefined && status >= 400 && status < 500;
}

/** The key itself is not accepted, or may not do this. */
export function isDenied(err: unknown): boolean {
  if (err instanceof ModuleCallError) return DENIED.has(err.code);
  const status = statusOf(err);
  return status === 401 || status === 403;
}

/** A key just made can be turned down for a while: asks again until then. */
export async function onceAccepted<T>(
  until: number,
  everyMs: number,
  work: () => Promise<T>,
): Promise<T> {
  for (;;) {
    try {
      return await work();
    } catch (err) {
      if (!isDenied(err) || Date.now() >= until) throw err;
      await new Promise((resolve) => setTimeout(resolve, everyMs));
    }
  }
}

/**
 * Whether a key can add and remove records in a zone, tried on a record of its
 * own under a name nobody uses. Says what went wrong, or null.
 */
export async function dnsWriteProblem(
  dns: IDnsProvider,
  zone: { id: string; name: string },
  retryAfterMs: number,
  acceptedBy = 0,
): Promise<string | null> {
  const name = `_flui-check-${randomBytes(8).toString('hex')}`;
  const ours = async () =>
    (await dns.listRecords(zone.id))
      .filter(
        (r) =>
          r.type === DnsRecordType.TXT &&
          (r.name === name || r.name === `${name}.${zone.name}`),
      )
      .map((r) => r.recordId);
  const cannotWrite = (err: unknown) =>
    `it cannot write to ${zone.name} (${errorText(err).replace(/\.$/, '')})`;

  let refused: unknown = null;
  let toDelete: string[] | null = null;
  try {
    const { recordId } = await onceAccepted(acceptedBy, retryAfterMs, () =>
      dns.createRecord({
        zoneId: zone.id,
        type: DnsRecordType.TXT,
        name,
        value: VALUE,
        ttl: 300,
      }),
    );
    toDelete = [recordId];
  } catch (err) {
    refused = err;
    if (isRefusal(err)) return cannotWrite(err);
    // The record may be there all the same: an answer can be lost on its way.
  }

  let why: unknown = 'it is still there';
  for (let attempt = 1; attempt <= DELETE_ATTEMPTS; attempt++) {
    try {
      toDelete ??= await ours();
      if (toDelete.length === 0) return refused ? cannotWrite(refused) : null;
      refused = null;
      for (const recordId of toDelete) {
        await dns.deleteRecord(zone.id, recordId);
      }
      if ((await ours()).length === 0) return null;
    } catch (err) {
      why = err;
    }
    toDelete = null;
    if (attempt < DELETE_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
    }
  }
  return `the test record ${name} (TXT) could not be deleted from ${zone.name} (${errorText(why)}): delete it there`;
}
