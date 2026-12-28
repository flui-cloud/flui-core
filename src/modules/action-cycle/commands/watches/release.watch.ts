import type { DataSource } from 'typeorm';
import { isUuid } from '../command.core';
import type { Observation } from '../command-observer.service';
import type { OutcomeQuestion } from '../outcome-probe';

interface Release {
  applicationId: string;
  name?: string;
  /** Set when the answer already says this one will not start by itself. */
  problem?: string;
}

interface AppRow {
  id: string;
  name: string;
  status: string;
  error: string | null;
  buildStartedAt: Date | null;
  deletedAt: Date | null;
}

interface BuildRow {
  id: string;
  status: string;
  commitSha: string | null;
  imageRef: string | null;
  error: string | null;
  operationId: string | null;
  createdAt: Date;
}

interface OperationRow {
  id: string;
  kind: string;
  status: string;
  error: string | null;
  buildId: string | null;
  imageRef: string | null;
}

type Step = 'waiting' | 'done' | 'failed';
interface Seen {
  name: string;
  step: Step;
  says: string;
}

const GONE = new Set(['deleting', 'deleted']);
const UNFINISHED = new Set(['FAILED', 'CANCELLED']);

/**
 * From the build, when there is one, to the release that follows it. The
 * release is a separate operation that appears only when the build is over, so
 * the end of the first is not the end of the work.
 */
export async function watchRelease(
  db: DataSource,
  { args, result, since, operationId }: OutcomeQuestion,
): Promise<Observation> {
  if (createdOnly(result)) {
    return {
      state: 'succeeded',
      says: 'The application was created. It has not been started.',
    };
  }
  const asked = releasesIn(result, args?.params.id);
  if (asked.length === 0) {
    return {
      state: 'uncertain',
      reason: 'not_observable',
      says: 'It was sent, but Flui no longer knows which application it was for.',
    };
  }
  const seen: Seen[] = [];
  for (const release of asked) {
    seen.push(await look(db, release, since, operationId));
  }
  const observed = {
    applications: seen.map(({ name, step }) => ({ name, step })),
  };
  const left = leftOut(result);
  const says = [...seen.map(sentenceOf(seen.length > 1)), ...left].join(' ');
  if (seen.some((one) => one.step === 'waiting')) {
    return { state: 'waiting', observed, says };
  }
  return seen.some((one) => one.step === 'failed')
    ? { state: 'failed', reason: 'failed', observed, says }
    : { state: 'succeeded', observed, says };
}

const sentenceOf =
  (many: boolean) =>
  ({ name, says }: Seen): string =>
    many ? `${name}: ${says}` : says;

function createdOnly(result: unknown): boolean {
  const answer = result as {
    application?: unknown;
    operation?: unknown;
  } | null;
  return !!answer?.application && answer.operation === null;
}

function releasesIn(result: unknown, fromRoute?: string): Release[] {
  const answer = (result ?? {}) as {
    units?: {
      applicationId: string;
      name: string;
      armed: boolean;
      reason?: string;
    }[];
    application?: { id?: string; name?: string };
    applicationId?: string;
    name?: string;
  };
  if (Array.isArray(answer.units)) {
    return answer.units.map((unit) => ({
      applicationId: unit.applicationId,
      name: unit.name,
      problem: unit.armed
        ? undefined
        : `it was created, but it will not start by itself after its build: ${unit.reason ?? 'no reason was given.'}`,
    }));
  }
  const id = answer.applicationId ?? answer.application?.id ?? fromRoute;
  return isUuid(id)
    ? [{ applicationId: id, name: answer.name ?? answer.application?.name }]
    : [];
}

function leftOut(result: unknown): string[] {
  const skipped = (
    result as { skipped?: { unitId: string; reason: string }[] } | null
  )?.skipped;
  return (skipped ?? []).map(
    ({ unitId, reason }) => `Left out: ${unitId} (${reason}).`,
  );
}

async function look(
  db: DataSource,
  release: Release,
  since: Date,
  operationId: string | undefined,
): Promise<Seen> {
  const [app]: AppRow[] = await db.query(
    `SELECT id, name, status::text AS status, "reconciliationError" AS error,
            "buildStartedAt", "deletedAt"
       FROM applications WHERE id = $1`,
    [release.applicationId],
  );
  const name = app?.name ?? release.name ?? 'The application';
  const at = (step: Step, says: string): Seen => ({ name, step, says });
  if (!app || app.deletedAt || GONE.has(app.status)) {
    return at('failed', 'It was removed before it was running.');
  }
  if (release.problem) return at('failed', release.problem);

  const builds: BuildRow[] = await db.query(
    `SELECT id, status::text AS status, "commitSha", "imageRef",
            "errorMessage" AS error, "operationId", "createdAt"
       FROM app_builds
      WHERE "applicationId" = $1 AND ("createdAt" >= $2 OR "updatedAt" >= $2)
      ORDER BY "createdAt"`,
    [app.id, since],
  );
  const operations: OperationRow[] = await db.query(
    `SELECT id, "operationType"::text AS kind, status::text AS status, "errorMessage" AS error,
            metadata->>'buildId' AS "buildId", metadata->>'imageRef' AS "imageRef"
       FROM infrastructure_operations
      WHERE "resourceId" = $1 AND "createdAt" >= $2
        AND "operationType"::text IN ('deploy_application', 'build_application')
      ORDER BY "createdAt"`,
    [app.id, since],
  );

  const build =
    builds.find((row) => new Date(row.createdAt) >= since) ?? builds.at(-1);
  const deploys = operations.filter((row) => row.kind === 'deploy_application');
  const deploy =
    deploys.find((row) => row.id === operationId) ??
    (build ? deploys.find((row) => isFor(row, build)) : deploys[0]);
  if (deploy) return at(...deployed(deploy));

  const failedBuild =
    build && UNFINISHED.has(build.status)
      ? build
      : operations.find(
          (row) =>
            row.kind === 'build_application' && UNFINISHED.has(row.status),
        );
  if (failedBuild) {
    const why = failedBuild.error?.trim() || app.error?.trim();
    return at(
      'failed',
      failedBuild.status === 'CANCELLED'
        ? 'The build was cancelled.'
        : `The build failed${why ? `: ${why}` : '.'}`,
    );
  }
  // GitHub's own notice of a failed build reaches the application and not the build.
  const failedSince =
    app.status === 'failed' &&
    app.buildStartedAt &&
    new Date(app.buildStartedAt) >= since;
  if (failedSince) {
    return at(
      'failed',
      `It did not start: ${app.error?.trim() || 'the build failed.'}`,
    );
  }
  return build?.status === 'COMPLETED'
    ? at('waiting', 'The build is done, and the application is about to start.')
    : at('waiting', 'The build is running. The application starts after it.');
}

function isFor(operation: OperationRow, build: BuildRow): boolean {
  if (operation.buildId && operation.buildId === build.id) return true;
  if (!operation.imageRef) return false;
  if (build.imageRef && operation.imageRef === build.imageRef) return true;
  return (
    !!build.commitSha &&
    operation.imageRef.endsWith(`:${build.commitSha.slice(0, 7)}`)
  );
}

function deployed(operation: OperationRow): [Step, string] {
  if (operation.status === 'COMPLETED') return ['done', 'It is running.'];
  if (!UNFINISHED.has(operation.status)) {
    return ['waiting', 'The application is starting.'];
  }
  return [
    'failed',
    operation.error?.trim() ||
      (operation.status === 'CANCELLED'
        ? 'The start was cancelled.'
        : 'It did not start.'),
  ];
}
