import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { byCodeUnit } from '../../common/utils/by-code-unit.util';
import { currencyOf } from '../infrastructure/clusters/costs/provider-billing';
import { CLUSTER_CURRENCY } from '../infrastructure/scaling/scaling-consequence';
import {
  ONLY_BACKUPS_TRAVEL,
  whyNoneNamed,
} from '../stacks/data/real/data-choice.core';
import {
  type DataChoice,
  momentLabel,
} from '../stacks/data/real/real-data.core';
import {
  ActionBinding,
  SUBJECT_TABLE_OF_PARAM,
  subjectTableOf,
} from './action-cycle.core';
import { GOES_TO } from './copy-target.core';
import {
  ASKS_PREVIEW,
  COPIES,
  COPIES_DATA,
  COPIES_DATA_AGAIN,
  MAKES_INSTANCE,
  type NewBackup,
  RETRIES_INSTANCE,
  SETS_PREVIEWS,
  UPDATES_INSTANCE,
  UUID,
  backupsTaken,
  goesOnWith,
  newBackupsWaiting,
  readCopy,
  unrecognisedIn,
} from './copy-target.reader';
import { openedToAnybody } from './opened-to-anybody.reader';
import { DEPENDS_ON_STATE, StackStateReader } from './stack-state.reader';

const DELETES_APPLICATION = 'DELETE /applications/:id';
const REMOVES_APPLICATION = 'DELETE /applications/:id/install';
const UNINSTALLS = 'DELETE /catalog/installs/:id';

const RETRIES_COPY = 'POST /projects/:projectId/stacks/:stackId/cloning/retry';
export interface TakenService {
  id: string;
  label: string;
}

interface ServiceRow {
  id: string;
  name: string;
  block: string | null;
}

interface CopyRow {
  asked: boolean;
  choice: AskedData[] | null;
  /** Keys whose data is written again, unless the next request says otherwise. */
  again: { component: string; variable: string }[] | null;
}

interface AskedData {
  component: string;
  use: string;
  from?: string;
  fresh?: boolean;
  artifactId?: string;
  takenAt?: string;
  at?: string;
  isUnknown?: boolean;
}

const LEFT_TO_FLUI: TakenService = {
  id: 'data',
  label: 'all the data it can but that of Redis and Valkey',
};

const DATA_NOT_READ =
  'Flui could not read which data this would copy. Nothing was changed. Try again.';

const PLACE_NOT_READ =
  'Flui could not read where this copy would go. Nothing was changed. Try again.';
const DATA_NOT_SAID =
  'The copy is on another cluster than the original, where its data comes from a backup, and this does not say which. Nobody was asked. Ask for the plan first, then send every one of its `choices` in `databases`, as it shows them.';

const OPEN_NOT_READ =
  'Flui could not read who could open the instances this makes. Nobody was asked. Try again.';

const NO_CHOICE =
  'Something in `databases` is no choice. Nobody was asked. Ask for the plan first, then send every one of its `choices`, as it shows them.';

interface InstallRow {
  id: string;
  name: string;
  applicationIds: string[] | null;
  dependencyInstallIds: string[] | null;
}

/**
 * Puts a name where a request would otherwise show an id.
 *
 * A person deciding whether to remove "application 9f68e8cd-…" has to go and
 * look up which one that is; "application flui-managed" they can answer. The
 * name is read once, when the request is raised, and frozen into its sentence.
 */
@Injectable()
export class ActionSubjectNames {
  private readonly logger = new Logger(ActionSubjectNames.name);

  constructor(
    private readonly db: DataSource,
    @Optional() private readonly states?: StackStateReader,
  ) {}

  async label(
    action: string,
    binding: ActionBinding | undefined,
    body?: unknown,
  ): Promise<ActionBinding | undefined> {
    if (!binding) return binding;
    const also = await this.alsoTaken(action, binding, body);
    const taken = also.map((t) => t.label);
    const shown = { ...binding };
    for (const [param, id] of Object.entries(binding)) {
      const name = await this.nameOf(action, param, id).catch(() => undefined);
      if (name) shown[param] = name;
    }
    if (taken.length) {
      const subject = SUBJECT_OF[action] ?? 'id';
      shown[subject] = `${shown[subject]} (with ${taken.join(', ')})`;
    }
    return shown;
  }

  /**
   * The databases and services a removal takes along, each with the id of its
   * record. All that were created for it: one that turns out to be shared
   * stays, and saying it could go is the safe side of the question. Refuses when
   * they cannot be read: an approval would not name what it gives away. For data
   * copied again, that which was chosen before, unless `body` says it. For an
   * instance that goes on, the new backups that were taken for it meanwhile.
   * For instances anybody could open, that they are, or what is used through one.
   */
  async alsoTaken(
    action: string,
    binding: ActionBinding | undefined,
    body?: unknown,
  ): Promise<TakenService[]> {
    if (action === COPIES_DATA_AGAIN) {
      return this.dataAskedBefore(binding?.stackId, body);
    }
    if (GOES_ON.has(action)) return this.newBackupsOf(action, binding, body);
    if (OPENS.has(action)) return this.openedBy(action, binding, body);
    const id = binding?.id;
    if (!id || !UUID.test(id)) return [];
    try {
      if (action === UNINSTALLS) return await this.dependenciesOf('id', id);
      if (action !== DELETES_APPLICATION && action !== REMOVES_APPLICATION) {
        return [];
      }
      return [
        ...(await this.attachedTo(id)),
        ...(await this.dependenciesOf(
          'application',
          id,
          action === DELETES_APPLICATION,
        )),
      ];
    } catch (err) {
      this.logger.error(
        `services going with ${action} ${id} not read: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(
        'Flui could not read which databases this would take away. Nothing was changed. Try again.',
      );
    }
  }

  /** Whether a yes to this depends on what is there, and has to be asked again when that changes. */
  dependsOnWhatIsThere(action: string): boolean {
    return CHECKED_AGAIN.has(action);
  }

  /** What a yes to this covers beyond its arguments, by id, for as long as it is the same. */
  async covered(
    action: string,
    binding: ActionBinding | undefined,
    body?: unknown,
  ): Promise<string[]> {
    if (!CHECKED_AGAIN.has(action)) return [];
    const taken = await this.alsoTaken(action, binding, body);
    const holds = await this.holdsRealData(action, binding, body);
    const state = await this.states?.of(action, binding, body);
    return [
      ...taken.map(({ id }) => id).sort(byCodeUnit),
      ...(holds ? ['real data'] : []),
      ...(state ? [state] : []),
    ];
  }

  private async openedBy(
    action: string,
    binding: ActionBinding | undefined,
    body: unknown,
  ): Promise<TakenService[]> {
    try {
      return await openedToAnybody(this.db, action, binding, body);
    } catch (err) {
      this.logger.error(
        `who could open what ${action} makes not read: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(OPEN_NOT_READ);
    }
  }

  private async dataAskedBefore(
    stackId: string | undefined,
    body: unknown,
  ): Promise<TakenService[]> {
    const { dataKeys } = (body ?? {}) as { dataKeys?: unknown };
    const saysData = !!choicesIn(body)?.length;
    const saysKeys = Array.isArray(dataKeys) && dataKeys.length > 0;
    if (saysData && saysKeys) return [];
    if (!stackId || !UUID.test(stackId)) return [];
    try {
      const before = await this.askedBefore(stackId);
      if (!before?.asked) return [];
      return [
        ...(saysData ? [] : dataIn(before)),
        ...(saysKeys ? [] : keysIn(before)),
      ];
    } catch (err) {
      this.logger.error(
        `the choice of data of ${stackId} not read: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(DATA_NOT_READ);
    }
  }

  private async askedBefore(stackId: string): Promise<CopyRow | undefined> {
    const rows: CopyRow[] = await this.db.query(
      `SELECT cloning->>'realData' IS NOT NULL AS asked, cloning->'realData'->'databases' AS choice, cloning->'realData'->'reencrypt' AS again FROM "stacks" WHERE id = $1 LIMIT 1`,
      [stackId],
    );
    return rows[0];
  }

  private async waitingFor(
    action: string,
    binding: ActionBinding | undefined,
    body: unknown,
  ): Promise<NewBackup[]> {
    const waiting: NewBackup[] = [];
    for (const id of await goesOnWith(this.db, action, binding, body)) {
      waiting.push(...(await newBackupsWaiting(this.db, id)));
    }
    return waiting;
  }

  private async newBackupsOf(
    action: string,
    binding: ActionBinding | undefined,
    body: unknown,
  ): Promise<TakenService[]> {
    try {
      const waiting = await this.waitingFor(action, binding, body);
      return waiting.map(({ component, artifactId, takenAt }) => ({
        id: `new backup ${artifactId}`,
        label: `the data of ${JSON.stringify(component)} from the backup that was taken for it on ${momentLabel(takenAt)}`,
      }));
    } catch (err) {
      this.logger.error(
        `the new backups for ${action} not read: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(DATA_NOT_READ);
    }
  }

  /**
   * The body its sentence is written from: where the copy goes, by name, and
   * beside each backup it names, when that was taken, and beside each part it
   * copies, that Flui does not recognise its files. Whoever asks cannot say any
   * of it. Of a backup that is not of that component nothing is told.
   */
  async told(
    action: string,
    binding: ActionBinding | undefined,
    body: unknown,
  ): Promise<unknown> {
    const spends = SPENDING_CEILING_OF[action];
    if (spends) return this.withCurrency(spends, binding, body);
    if (!COPIES.has(action)) return body;
    const asked = (body && typeof body === 'object' ? body : {}) as object;
    const databases = choicesIn(body);
    const ids = (databases ?? [])
      .map((c) => c?.artifactId)
      .filter((id) => typeof id === 'string' && UUID.test(id));
    try {
      const copy = await readCopy(this.db, action, binding, body);
      const takenAt = await backupsTaken(this.db, ids, copy?.stackId);
      const unknown = databases?.some((c) => c?.use === 'copy')
        ? await unrecognisedIn(this.db, copy?.stackId)
        : new Set<string>();
      return {
        ...asked,
        ...(databases
          ? {
              databases: databases.map((c) => {
                if (!c || typeof c !== 'object') return c;
                const { takenAt: _, isUnknown: __, ...rest } = c;
                const isUnknown =
                  rest.use === 'copy' && unknown.has(rest.component);
                const said = { ...rest, ...(isUnknown ? { isUnknown } : {}) };
                if (!said.artifactId) return said;
                const id = String(said.artifactId).toLowerCase();
                return {
                  ...said,
                  takenAt: takenAt.get(`${id} ${said.component}`) ?? null,
                };
              }),
            }
          : {}),
        ...(copy ? { [GOES_TO]: copy.target } : {}),
      };
    } catch (err) {
      this.logger.error(`the copy not read: ${(err as Error).message}`);
      throw new ServiceUnavailableException(
        COPIES_DATA.has(action) ? DATA_NOT_READ : PLACE_NOT_READ,
      );
    }
  }

  /** A spending ceiling is in the currency of the cluster's provider. */
  private async withCurrency(
    { param, query }: { param: string; query: string },
    binding: ActionBinding | undefined,
    body: unknown,
  ): Promise<unknown> {
    const id = binding?.[param];
    if (!id || !UUID.test(id) || !body || typeof body !== 'object') return body;
    try {
      const rows: { provider?: string }[] = await this.db.query(query, [id]);
      const provider = rows[0]?.provider;
      return provider
        ? { ...body, [CLUSTER_CURRENCY]: currencyOf(provider) }
        : body;
    } catch (err) {
      this.logger.error(`the currency not read: ${(err as Error).message}`);
      return body;
    }
  }

  /**
   * Which backup data comes from has to be said, and to another cluster it
   * comes from nothing else: refused here, before a person is asked to agree to
   * what cannot be.
   */
  async assertDataSaid(
    action: string,
    binding: ActionBinding | undefined,
    body: unknown,
  ): Promise<void> {
    if (!COPIES_DATA.has(action)) return;
    const said = choicesIn(body) ?? [];
    if (said.some((c) => !c || typeof c !== 'object')) {
      throw new BadRequestException(NO_CHOICE);
    }
    const unnamed = whyNoneNamed(said as DataChoice[]);
    if (unnamed) throw new BadRequestException(unnamed);
    const isLive = said.some((c) => c.use === 'copy' && c.from !== 'backup');
    if (said.length && !isLive) return;
    let isRefused: boolean;
    try {
      const copy = await readCopy(this.db, action, binding, body);
      isRefused =
        copy?.target.isAway === true &&
        (isLive ||
          !(
            action === COPIES_DATA_AGAIN &&
            (await this.askedBefore(binding.stackId))?.choice?.length
          ));
    } catch (err) {
      this.logger.error(`the copy not read: ${(err as Error).message}`);
      throw new ServiceUnavailableException(DATA_NOT_READ);
    }
    if (isRefused) {
      throw new BadRequestException(
        isLive ? ONLY_BACKUPS_TRAVEL : DATA_NOT_SAID,
      );
    }
  }

  /** Whether this starts code beside data of the original. What cannot be read counts as if it did. */
  async holdsRealData(
    action: string,
    binding: ActionBinding | undefined,
    body?: unknown,
  ): Promise<boolean> {
    if (action !== RETRIES_COPY && !GOES_ON.has(action)) return false;
    try {
      if (GOES_ON.has(action)) {
        return (await this.waitingFor(action, binding, body)).length > 0;
      }
      const rows: { held: boolean }[] = await this.db.query(
        `SELECT cloning->>'realData' IS NOT NULL AS held FROM "stacks" WHERE id = $1 LIMIT 1`,
        [binding?.stackId],
      );
      return rows[0]?.held === true;
    } catch {
      return true;
    }
  }

  /** Whether what is there makes this more than an "always" covers. */
  async asksAPerson(
    action: string,
    binding: ActionBinding | undefined,
    body: unknown,
  ): Promise<boolean> {
    return !!(await this.states?.asksAPerson(action, binding, body));
  }

  private async nameOf(
    action: string,
    param: string,
    id: string,
  ): Promise<string | undefined> {
    if (!UUID.test(id)) return undefined;
    if (param === 'id' && action === UNINSTALLS) {
      return (await this.installs('id', id))[0]?.name?.trim();
    }
    if (param === 'instanceId') return this.instanceName(id);
    if (param === 'backupId') return this.backupName(id);
    const table =
      param === 'id' ? subjectTableOf(action) : SUBJECT_TABLE_OF_PARAM[param];
    if (!table) return undefined;
    const rows: { name?: string }[] = await this.db.query(
      `SELECT name FROM "${table}" WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows[0]?.name?.trim();
  }

  /** A temporary instance goes by its stack and its code. */
  private async instanceName(id: string): Promise<string | undefined> {
    const rows: { name?: string }[] = await this.db.query(
      `SELECT COALESCE(s.name || ' (' || i.code || ')', i.code) AS name FROM "stack_instances" i LEFT JOIN "stacks" s ON s.id = i."stackId" WHERE i.id = $1 LIMIT 1`,
      [id],
    );
    return rows[0]?.name?.trim();
  }

  private async backupName(id: string): Promise<string | undefined> {
    const rows: Parameters<typeof backupLabel>[0][] = await this.db.query(
      `SELECT "createdAt", "volumeName" FROM backup_artifacts WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] && backupLabel(rows[0]);
  }

  private async attachedTo(applicationId: string): Promise<TakenService[]> {
    const rows: ServiceRow[] = await this.db.query(
      `SELECT id, name, block FROM "application_services" WHERE "applicationId" = $1 AND "deletedAt" IS NULL ORDER BY name`,
      [applicationId],
    );
    return rows.filter((row) => row.block).map(asTaken);
  }

  /** What was installed only for an install; for one application alone, when it is the last of it. */
  private async dependenciesOf(
    by: 'id' | 'application',
    id: string,
    onlyIfLast = false,
  ): Promise<TakenService[]> {
    const [install] = await this.installs(by, id);
    const dependencies = install?.dependencyInstallIds ?? [];
    if (!dependencies.length) return [];
    if (onlyIfLast && (install.applicationIds ?? []).length > 1) return [];
    const rows: ServiceRow[] = await this.db.query(
      `SELECT i.id, i."displayName" AS name, d.slug AS block FROM "catalog_installs" i LEFT JOIN "catalog_app_definitions" d ON d.id = i."catalogAppDefinitionId" WHERE i.id = ANY($1::uuid[]) AND i."deletedAt" IS NULL ORDER BY i."displayName"`,
      [dependencies],
    );
    return rows.map(asTaken);
  }

  private installs(
    by: 'id' | 'application',
    id: string,
  ): Promise<InstallRow[]> {
    const where =
      by === 'id' ? 'id = $1' : '"applicationIds"::jsonb @> to_jsonb($1::text)';
    return this.db.query(
      `SELECT id, "displayName" AS name, "applicationIds", "dependencyInstallIds" FROM "catalog_installs" WHERE ${where} AND "deletedAt" IS NULL LIMIT 1`,
      [id],
    );
  }
}

const SPENDING_CEILING_OF: Record<string, { param: string; query: string }> = {
  'POST /infrastructure/clusters/:clusterId/scaling-groups': {
    param: 'clusterId',
    query: `SELECT provider FROM "infrastructure_clusters" WHERE id = $1 LIMIT 1`,
  },
  'PATCH /infrastructure/scaling-groups/:id': {
    param: 'id',
    query: `SELECT c.provider FROM "infrastructure_scaling_groups" g JOIN "infrastructure_clusters" c ON c.id = g."clusterId" WHERE g.id = $1 LIMIT 1`,
  },
};

const SUBJECT_OF: Record<string, string> = {
  [COPIES_DATA_AGAIN]: 'stackId',
  [RETRIES_INSTANCE]: 'instanceId',
  [UPDATES_INSTANCE]: 'instanceId',
  [ASKS_PREVIEW]: 'stackId',
  [SETS_PREVIEWS]: 'stackId',
  [MAKES_INSTANCE]: 'stackId',
};

const OPENS: ReadonlySet<string> = new Set([SETS_PREVIEWS, MAKES_INSTANCE]);

/** They go on preparing an instance, on data that may not have got in yet. */
const GOES_ON: ReadonlySet<string> = new Set([
  RETRIES_INSTANCE,
  UPDATES_INSTANCE,
  ASKS_PREVIEW,
]);

const CHECKED_AGAIN: ReadonlySet<string> = new Set([
  DELETES_APPLICATION,
  REMOVES_APPLICATION,
  UNINSTALLS,
  RETRIES_COPY,
  COPIES_DATA_AGAIN,
  ...GOES_ON,
  ...OPENS,
  ...DEPENDS_ON_STATE,
]);

const choicesIn = (
  body: unknown,
): Array<Partial<AskedData> | null> | undefined => {
  const { databases } = (body ?? {}) as { databases?: unknown };
  return Array.isArray(databases) ? databases : undefined;
};

/** Everything of a choice that changes what is copied is in its id: a yes to one is not spent on another. */
const dataIn = ({ choice }: CopyRow): TakenService[] =>
  choice
    ? choice
        .filter((c) => c.use === 'copy')
        .map((c) => ({
          id: `data of ${JSON.stringify([c.component, c.from ?? 'live', !!c.fresh, c.artifactId ?? null, c.at ?? null])}`,
          label: `the data of ${JSON.stringify(c.component)}${fromWhere(c)}`,
        }))
    : [LEFT_TO_FLUI];

const keysIn = ({ again }: CopyRow): TakenService[] =>
  (again ?? []).map(({ component, variable }) => ({
    id: `written again ${JSON.stringify([component, variable])}`,
    label: `what ${JSON.stringify(variable)} of ${JSON.stringify(component)} protects written again with a new key`,
  }));

function fromWhere({ from, takenAt, at }: AskedData): string {
  if (from !== 'backup') return '';
  if (!takenAt) return ' from a new backup of it';
  return ` from its backup of ${momentLabel(takenAt)}${at ? `, as it was on ${momentLabel(at)}` : ''}`;
}

function asTaken(row: ServiceRow): TakenService {
  return {
    id: row.id,
    label: row.block ? `its ${row.block} "${row.name}"` : `its "${row.name}"`,
  };
}

/** The target under its name, whichever parameter of the route carries it. */
export function withNameOf(
  target: { id: string; name?: string } | null | undefined,
  binding: ActionBinding | undefined,
): ActionBinding | undefined {
  const name = target?.name?.trim();
  if (!binding || !name) return binding;
  return Object.fromEntries(
    Object.entries(binding).map(([key, value]) => [
      key,
      value === target?.id ? name : value,
    ]),
  );
}

/** A backup has no name of its own: when it was made, and of what, is what tells it from the others. */
function backupLabel(row: {
  createdAt: Date | string;
  volumeName?: string | null;
}): string | undefined {
  const made = new Date(row.createdAt);
  if (Number.isNaN(made.getTime())) return undefined;
  const day = made.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const volume = row.volumeName ? ` (${row.volumeName})` : '';
  return `made on ${day} at ${made.toISOString().slice(11, 16)} UTC${volume}`;
}
