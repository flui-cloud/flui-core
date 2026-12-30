import type { PreviewToRemoveDto } from '../dto/preview-settings.dto';
import type {
  PreviewNoteDto,
  PreviewRemovedNowDto,
} from '../dto/stack-previews-plan.dto';
import {
  STACK_PREVIEWS_REMOVE_MORE_CODE,
  stackConflict,
} from '../stack-errors';
import { noteOf } from './preview-notes.core';

type Going = Pick<
  PreviewRemovedNowDto,
  'repository' | 'number' | 'backedUp' | 'stays'
> & {
  /** Its own end came, whatever its pull request is. */
  ended?: boolean;
};

export const LAST_BACKUPS_MEAN = noteOf(
  'last_backups',
  'Before Flui removes an instance by itself it backs up its PostgreSQL and MariaDB databases, and nothing else of it. An instance that cannot be backed up is not removed, and goes on taking the place of one until somebody looks at it. These go without a backup all the same: one with code of another repository, one with data of the original that is not anonymized or with a key of the original, one that never became ready, and one without such a database. Each backup may be as big as its database, up to 20 GB, and is deleted after 30 days: nothing limits how much those of many pull requests take together in your storage.',
);

const nameOf = (p: PreviewToRemoveDto): string =>
  `#${p.number} of ${p.repository}`;
const inWords = (all: PreviewToRemoveDto[]): string =>
  all.map(nameOf).join(', ');

const becauseOf = (going: Going[]): string => {
  const closed = going.some((g) => !g.ended);
  if (!going.some((g) => g.ended)) return 'the pull request is closed already';
  return closed
    ? 'the pull request is closed already, or their end has come'
    : 'their end has come';
};

export function removalNotes(
  going: Going[],
  unknown: string[],
  isSet: boolean,
): PreviewNoteDto[] {
  const lastBackup = isSet || going.some((g) => g.backedUp);
  const noted: PreviewNoteDto[] = [];
  if (going.length) {
    const many = `${going.length} instance${going.length === 1 ? '' : 's'}`;
    noted.push(
      noteOf(
        'removes_now',
        `Saving this removes ${many}${lastBackup ? '' : ' at once, with the data inside'}, because ${becauseOf(going)}: ${inWords(going)}.${lastBackup ? backupsOf(going) : ''}`,
      ),
    );
  }
  if (unknown.length) {
    noted.push(
      noteOf(
        'closed_unknown',
        `GitHub does not say now whether these are closed: ${unknown.join(', ')}. The instance of one that is may be removed as soon as this is saved, ${lastBackup ? 'its PostgreSQL and MariaDB databases backed up first where they can be, and the rest with it.' : 'with the data inside.'}`,
      ),
    );
  }
  return noted;
}

/** Of those that whoever reads this may look at, and nothing of the others. */
function backupsOf(going: Going[]): string {
  const kept = going.filter((g) => g.backedUp).length;
  const first = 'PostgreSQL and MariaDB databases are backed up first';
  if (kept === going.length) return ` Their ${first}, and the rest goes.`;
  const others = kept ? ` Of ${kept}, the ${first}, and the rest goes.` : '';
  const said = (
    stays: boolean | null,
    one: string,
    many: string,
    end: string,
  ) => {
    const these = going.filter(
      (g) => g.backedUp === false && g.stays === stays,
    );
    if (!these.length) return '';
    const what = these.length === 1 ? one : many;
    return ` ${these.length} ${what} (${inWords(these)})${end}`;
  };
  return [
    others,
    said(
      false,
      'goes without a backup',
      'go without a backup',
      ': what is in them is lost at once.',
    ),
    said(
      true,
      'cannot be backed up, and stays until somebody chooses',
      'cannot be backed up, and stay until somebody chooses',
      '.',
    ),
    said(
      null,
      'may go without a backup',
      'may go without a backup',
      ': Flui could not tell now.',
    ),
  ].join('');
}

/** Refuses to remove more than somebody agreed to. */
export function assertAgreed(
  agreed: PreviewToRemoveDto[],
  going: PreviewRemovedNowDto[] | null,
  isSet: boolean,
): void {
  if (!going) {
    throw stackConflict(
      STACK_PREVIEWS_REMOVE_MORE_CODE,
      'GitHub does not say now which pull requests are closed, so Flui cannot tell whether saving this would remove more instances than those agreed to. Nothing was changed. Try again shortly.',
    );
  }
  const known = new Set(agreed.map((p) => nameOf(p).toLowerCase()));
  const more = going.filter((p) => !known.has(nameOf(p).toLowerCase()));
  if (!more.length) return;
  const lastBackup = isSet || more.some((g) => g.backedUp);
  throw stackConflict(
    STACK_PREVIEWS_REMOVE_MORE_CODE,
    `Saving this would now also remove the ${more.length === 1 ? 'instance' : 'instances'} of ${inWords(more)}, ${lastBackup ? '' : 'with the data inside, '}because the pull request is closed or the instance is past its end.${lastBackup ? backupsOf(more) : ''} Nothing was changed. Look at the plan again.`,
  );
}
