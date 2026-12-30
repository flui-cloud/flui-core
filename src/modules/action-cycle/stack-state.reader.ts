import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import {
  type InstanceDefaults,
  networkNow,
  opensToAnybody,
  opensUnasked,
  sharedThrough,
} from '../stacks/core/instance-settings.core';
import { type CopyRemap, remapStack } from '../stacks/core/copy-remap.core';
import { usedTogether } from '../stacks/core/remap-notes.core';
import { photograph } from '../stacks/core/stack-snapshot.core';
import { StackInstanceState } from '../stacks/core/stack-instance-state.core';
import { answersOf } from '../stacks/dto/stack-copy-request.dto';
import { vouchesForData } from '../stacks/dto/stack-instance-request.dto';
import type { StackInstanceDependencyChoice } from '../stacks/entities/stack-instance.entity';
import { isLastBackupBegun } from '../stacks/last-backup/last-backup.core';
import { settingsFrom } from '../stacks/previews/preview-settings.core';
import {
  type StackPreviewSettings,
  isPreviewKey,
} from '../stacks/previews/stack-previews.core';
import { StackCopyReader } from '../stacks/services/stack-copy-reader.service';
import type { ActionBinding } from './action-cycle.core';
import {
  ASKS_PREVIEW,
  CLONES,
  COPIES_DATA_AGAIN,
  type LivePreview,
  MAKES_INSTANCE,
  RETRIES_INSTANCE,
  SETS_DEFAULTS,
  SETS_PREVIEWS,
  STOPS_FORKS,
  UPDATES_INSTANCE,
  UUID,
  livePreviews,
  placeOfPreview,
  previewsAsked,
} from './copy-target.reader';
import { type StackState, asksAPerson, stateToken } from './stack-state.core';

type Fields = Readonly<Record<string, unknown>>;

interface StackRow {
  id: string;
  projectId: string;
  clusterId: string;
  previews: StackPreviewSettings | null;
  forks: boolean;
  defaults: InstanceDefaults | null;
}

/** A copy as the plan of it would have it, and whom it uses. */
interface Copy {
  remap: CopyRemap;
  /** As `sharedThrough` says it. */
  through: string[];
  shares: string[];
}

/** The actions whose words depend on what is there now. */
export const DEPENDS_ON_STATE: ReadonlySet<string> = new Set([
  MAKES_INSTANCE,
  UPDATES_INSTANCE,
  RETRIES_INSTANCE,
  ASKS_PREVIEW,
  SETS_PREVIEWS,
  SETS_DEFAULTS,
  STOPS_FORKS,
  COPIES_DATA_AGAIN,
  ...CLONES,
]);

const listIn = <T>(value: unknown): T[] | undefined =>
  Array.isArray(value) ? (value as T[]) : undefined;

/** Reads what of a stack decides what a request about it does. It changes nothing. */
@Injectable()
export class StackStateReader {
  private readonly logger = new Logger(StackStateReader.name);

  constructor(
    private readonly db: DataSource,
    private readonly copies: StackCopyReader,
    private readonly encryption: EncryptionService,
  ) {}

  /** Undefined where nothing depends on it, and also when it cannot be read: a request may still be asked, without its risks. */
  async of(
    action: string,
    binding: ActionBinding | undefined,
    body: unknown,
  ): Promise<string | undefined> {
    const state = await this.found(action, binding, body);
    return state ? stateToken(state) : undefined;
  }

  /** Whether an "always" does not cover it as things are. What cannot be read counts as if it did not. */
  async asksAPerson(
    action: string,
    binding: ActionBinding | undefined,
    body: unknown,
  ): Promise<boolean> {
    const state = await this.found(action, binding, body);
    return state === undefined || (!!state && asksAPerson(state, body));
  }

  /** Null where nothing depends on it, undefined when it could not be read. */
  private async found(
    action: string,
    binding: ActionBinding | undefined,
    body: unknown,
  ): Promise<StackState | null | undefined> {
    if (!DEPENDS_ON_STATE.has(action)) return null;
    const asked = (body && typeof body === 'object' ? body : {}) as Fields;
    try {
      return await this.read(action, binding ?? {}, asked);
    } catch (error) {
      this.logger.error(
        `what is there for ${action} not read: ${(error as Error).message}`,
      );
      return undefined;
    }
  }

  private async read(
    action: string,
    binding: ActionBinding,
    asked: Fields,
  ): Promise<StackState | null> {
    if (action === UPDATES_INSTANCE && asked.expiresAt) {
      return this.endOf(binding);
    }
    if (action === UPDATES_INSTANCE || action === RETRIES_INSTANCE) {
      return vouchesForData(asked) ? this.dataOf(binding) : null;
    }
    const stack = await this.stackOf(binding);
    if (!stack) return null;
    if (action === COPIES_DATA_AGAIN) return this.askedBefore(stack);
    if (action === MAKES_INSTANCE) return this.instanceOf(stack, asked);
    if (action === ASKS_PREVIEW) return this.previewOf(stack, asked);
    if (action === SETS_PREVIEWS) return this.previewsOf(stack, asked);
    if (action === STOPS_FORKS) {
      return { removesClosed: !!stack.previews?.remove };
    }
    if (action === SETS_DEFAULTS) {
      return { network: stack.defaults?.network?.mode ?? null };
    }
    const { remap, shares } = await this.copyOf(stack, 'clone', asked);
    return { shares, carriesKeys: remap.carriesSourceKeys };
  }

  private async endOf({
    instanceId,
    projectId,
  }: ActionBinding): Promise<StackState | null> {
    if (![instanceId, projectId].every((id) => UUID.test(id))) return null;
    const [row]: {
      expiresAt: Date;
      originKey: string;
      previews: StackPreviewSettings | null;
    }[] = await this.db.query(
      `SELECT i."expiresAt", i."originKey", s.previews FROM "stack_instances" i LEFT JOIN "stacks" s ON s.id = i."stackId" WHERE i.id = $1 AND i."projectId" = $2`,
      [instanceId, projectId],
    );
    if (!row) return null;
    return {
      endsAt: new Date(row.expiresAt).toISOString(),
      lastBackup: isPreviewKey(row.originKey) && !!row.previews?.lastBackup,
    };
  }

  private async dataOf({
    instanceId,
    projectId,
  }: ActionBinding): Promise<StackState | null> {
    if (![instanceId, projectId].every((id) => UUID.test(id))) return null;
    const [row]: { generation: number }[] = await this.db.query(
      `SELECT generation FROM "stack_instances" WHERE id = $1 AND "projectId" = $2`,
      [instanceId, projectId],
    );
    return row ? { dataAt: row.generation } : null;
  }

  private async stackOf({
    stackId,
    projectId,
  }: ActionBinding): Promise<StackRow | undefined> {
    if (![stackId, projectId].every((id) => UUID.test(id))) return undefined;
    const [row]: StackRow[] = await this.db.query(
      `SELECT id, "projectId", "clusterId", previews, "forkPreviews" IS NOT NULL AS forks, "instanceDefaults" AS defaults FROM "stacks" WHERE id = $1 AND "projectId" = $2 AND "deletedAt" IS NULL`,
      [stackId, projectId],
    );
    return row;
  }

  private async askedBefore({ id }: StackRow): Promise<StackState> {
    const [row]: { choice: { use: string }[] | null }[] = await this.db.query(
      `SELECT cloning->'realData'->'databases' AS choice FROM "stacks" WHERE id = $1`,
      [id],
    );
    const choice = row?.choice ?? [];
    return {
      startsEmpty: choice.length > 0 && choice.every((c) => c.use === 'empty'),
    };
  }

  private async instanceOf(
    stack: StackRow,
    asked: Fields,
  ): Promise<StackState> {
    const { remap, shares, through } = await this.copyOf(
      stack,
      'instance',
      asked,
    );
    const { carriesSourceKeys: carriesKeys } = remap;
    const { signIn, network } = asked as {
      signIn?: boolean | null;
      network?: { mode?: string } | null;
    };
    const isOfPullRequest = listIn<Fields | null>(asked.versions)?.some(
      (v) => v?.from === 'pull_request',
    );
    const mode =
      network?.mode ??
      stack.defaults?.network?.mode ??
      (isOfPullRequest ? 'closed' : 'open');
    return {
      shares,
      carriesKeys,
      reachesOut: !carriesKeys && mode === 'open',
      open:
        !carriesKeys &&
        (signIn ?? !opensUnasked(stack.defaults, through)) === false,
    };
  }

  /** One that is there already goes on as it was made. */
  private async previewOf(stack: StackRow, asked: Fields): Promise<StackState> {
    const { live, isTheOne } = await previewsAsked(this.db, stack.id, asked);
    const apart = live.filter((i) => !i.realData);
    // Data called good is kept, whatever the settings say of its history.
    const isGood = (i: LivePreview) =>
      vouchesForData(asked) && i.state === StackInstanceState.NEEDS_CHECK;
    const isApart = isTheOne && !apart.length;
    const { shares } = isApart
      ? { shares: [] }
      : await this.copyOf(stack, 'instance', {}, stack.previews ?? {});
    return {
      shares,
      reachesOut:
        apart.some((i) => networkNow(i).mode === 'open') ||
        (!isTheOne && this.opensNetwork(stack)),
      losesRewritten:
        stack.previews?.onForcePush === 'recreate' &&
        apart.some((i) => !isGood(i)),
      ...(live.some(isGood) ? { dataAt: live.find(isGood).generation } : {}),
      forks: stack.forks,
      clusterId: await placeOfPreview(
        this.db,
        {
          stackId: stack.id,
          to: stack.previews?.clusterId ?? stack.clusterId,
          forks: stack.forks,
        },
        asked,
      ),
    };
  }

  private async previewsOf(
    stack: StackRow,
    asked: Fields,
  ): Promise<StackState> {
    const next = settingsFrom(asked as never, stack.previews);
    const makes = next.create || next.recreate;
    const copy =
      makes || next.comment
        ? await this.copyOf(stack, 'instance', {}, next)
        : null;
    const live = await livePreviews(this.db, stack.id);
    const now = new Date();
    const stopsLastBackup = !!stack.previews?.lastBackup && !next.lastBackup;
    return {
      lastBackup: next.lastBackup,
      stopsLastBackup,
      losesKept:
        stopsLastBackup &&
        live.some(
          (i) => i.expiresAt <= now && !isLastBackupBegun(i, i.expiresAt),
        ),
      removeAfterHours: next.removeAfterHours,
      forks: stack.forks && (makes || next.update),
      ...(makes
        ? { shares: copy.shares, reachesOut: this.opensNetwork(stack) }
        : {}),
      ...(copy
        ? {
            open:
              opensUnasked(stack.defaults, copy.through) ||
              live.some(opensToAnybody),
          }
        : {}),
    };
  }

  /** For a pull request it is closed when its stack says nothing. */
  private opensNetwork({ defaults }: StackRow): boolean {
    return defaults?.network?.mode === 'open';
  }

  /** Worked out as the plan does, and never made. */
  private async copyOf(
    stack: StackRow,
    kind: 'instance' | 'clone',
    asked: Fields = {},
    { clusterId = null }: Partial<StackPreviewSettings> = {},
  ): Promise<Copy> {
    const isClone = kind === 'clone';
    const dependencyChoices = listIn<StackInstanceDependencyChoice>(
      asked.dependencyChoices,
    );
    const snapshot = photograph(await this.copies.rows(stack.id), (sealed) =>
      this.opened(sealed),
    );
    const destination = {
      kind,
      code: 'xxxxxx',
      namespace: '',
      clusterId: (asked.clusterId as string) ?? clusterId ?? stack.clusterId,
      projectId: (isClone && (asked.projectId as string)) || stack.projectId,
      dependencyChoices,
    };
    const remap = remapStack(
      snapshot,
      destination,
      [],
      await this.copies.world(snapshot, destination),
      answersOf(listIn(asked.answers)),
    );
    return {
      remap,
      through: sharedThrough(remap.shared, dependencyChoices),
      shares: usedTogether(snapshot, remap),
    };
  }

  private opened(sealed: string): string | null {
    try {
      return this.encryption.decrypt(sealed);
    } catch {
      return null;
    }
  }
}
