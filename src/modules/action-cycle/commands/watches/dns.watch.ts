import type { DataSource } from 'typeorm';
import { isUuid } from '../command.core';
import type { Observation } from '../command-observer.service';
import type { OutcomeQuestion } from '../outcome-probe';

/** The route is saved first, and put in place on the cluster after the answer. */
export async function watchRoute(
  db: DataSource,
  { args, since }: OutcomeQuestion,
): Promise<Observation> {
  const id = args?.params.endpointId;
  const rows: {
    status: string;
    error: string | null;
    looked: Date | null;
    fqdn: string;
  }[] = await db.query(
    `SELECT "reconciliationStatus"::text AS status, "errorMessage" AS error,
            "lastReconciliationAt" AS looked, fqdn
       FROM app_endpoints WHERE id = $1`,
    [isUuid(id) ? id : null],
  );
  const row = rows[0];
  if (!row) {
    return {
      state: 'failed',
      reason: 'gone',
      says: 'The address was removed before the new rules reached it.',
    };
  }
  const observed = { fqdn: row.fqdn, routeStatus: row.status };
  if (row.status === 'ERROR') {
    return {
      state: 'failed',
      reason: 'not_applied',
      observed,
      says: `The rules were saved, but ${row.fqdn} does not follow them yet: ${row.error?.trim() || 'they could not be applied.'}`,
    };
  }
  return row.status === 'IN_SYNC' && row.looked && row.looked >= since
    ? {
        state: 'succeeded',
        observed,
        says: `${row.fqdn} follows the new rules.`,
      }
    : {
        state: 'waiting',
        observed,
        says: `The rules were saved and are being applied to ${row.fqdn}.`,
      };
}

export async function watchSanCertificate(
  db: DataSource,
  { result, since }: OutcomeQuestion,
): Promise<Observation> {
  const id = (result as { id?: unknown } | null | undefined)?.id;
  if (!isUuid(id)) {
    return {
      state: 'uncertain',
      reason: 'not_observable',
      says: 'The certificate was asked for, but Flui no longer knows which one it was.',
    };
  }
  const rows: { status: string; error: string | null; looked: Date | null }[] =
    await db.query(
      `SELECT status::text AS status, "errorMessage" AS error, "lastReconciliationAt" AS looked
         FROM san_certificates WHERE id = $1`,
      [id],
    );
  const row = rows[0];
  const observed = { certificateId: id, certificateStatus: row?.status };
  if (!row) {
    return {
      state: 'failed',
      reason: 'gone',
      observed,
      says: 'The certificate was removed before it was ready.',
    };
  }
  if (row.status === 'valid') {
    return { state: 'succeeded', observed, says: 'The certificate is ready.' };
  }
  if (row.status === 'failed' || row.status === 'expired') {
    return {
      state: 'failed',
      reason: row.status,
      observed,
      says: `The certificate was not issued: ${row.error?.trim() || 'no reason was given.'}`,
    };
  }
  // Flui stamps this when it stops waiting for the issuer.
  return row.looked && row.looked >= since
    ? {
        state: 'uncertain',
        reason: 'not_reached',
        observed,
        says: 'The certificate was asked for, but it was not issued in the time Flui waits for it. It may still arrive.',
      }
    : {
        state: 'waiting',
        observed,
        says: 'Waiting for the certificate to be issued.',
      };
}
