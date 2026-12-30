import type { CopyRemap } from '../core/copy-remap.core';
import { inWords } from '../core/instance-settings.core';
import type { PreviewNoteDto } from '../dto/stack-previews-plan.dto';
import type { StackEntity } from '../entities/stack.entity';
import { type StackPreviewSettings, isOn } from './stack-previews.core';

/** One for each thing a note can say. A client may tell them apart by it, so none changes its meaning. */
export const PREVIEW_NOTE_CODES = [
  'left_behind',
  'removes_now',
  'closed_unknown',
  'no_last_backup',
  'last_backups',
  'not_checked',
  'uses_original',
  'open_to_anybody',
  'values_readable',
  'code_runs',
  'addresses_left_out',
  'comments_readable',
  'comments_open',
  'history_data_lost',
  'build_minutes',
  'forks_allowed',
  'forks_not_built',
  'in_your_name',
] as const;
export type PreviewNoteCode = (typeof PREVIEW_NOTE_CODES)[number];

export const noteOf = (
  code: PreviewNoteCode,
  message: string,
): PreviewNoteDto => ({ code, message });

/** The same notes twice: as they always were, and with the code of each. */
export const saidIn = (
  noted: PreviewNoteDto[],
): { notes: string[]; noted: PreviewNoteDto[] } => ({
  notes: noted.map(({ message }) => message),
  noted,
});

export const endsBy = (at: Date): string =>
  `It goes away by itself on ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC, or when somebody removes it.`;

export const leftBehindNote = (
  { number, repository }: { number: number; repository: string },
  expiresAt: Date,
): PreviewNoteDto =>
  noteOf(
    'left_behind',
    `Pull request #${number} of ${repository} has an instance, and previews are not set up there any more: Flui does not update it, nor remove it when the pull request is closed. ${endsBy(expiresAt)}`,
  );

export const noLastBackupNote = (why: string): PreviewNoteDto =>
  noteOf(
    'no_last_backup',
    `No last backup can be made as things are, so an instance Flui should remove by itself waits for somebody. ${why}`,
  );

export const notCheckedNote = (why: string): PreviewNoteDto =>
  noteOf(
    'not_checked',
    `Flui could not check now what an instance would be. ${why}`,
  );

/** Of a stack whose temporary instances are open unless somebody says otherwise. */
export const openedNote = (shares: string[]): PreviewNoteDto =>
  shares.length
    ? noteOf(
        'uses_original',
        `The instances ask for a sign-in, unlike the others of this stack: whoever signs in and opens one uses ${inWords(shares)} through it.`,
      )
    : noteOf(
        'open_to_anybody',
        'Anybody who has an address of an instance can open it, without signing in, as this stack has it for its temporary instances.',
      );

/** What only the plan says: how the instances would be, whoever asks. */
export function planNotes({
  stack,
  next,
  copy,
  open,
  builds,
}: {
  stack: Pick<StackEntity, 'forkPreviews'>;
  next: StackPreviewSettings;
  copy: Pick<CopyRemap, 'copiedAsIs' | 'toConfirm'> | null;
  /** Whether anybody can open those made when nobody says otherwise. */
  open: boolean;
  builds: boolean;
}): PreviewNoteDto[] {
  const noted: PreviewNoteDto[] = [];
  if (copy) {
    noted.push(
      copy.copiedAsIs.length
        ? noteOf(
            'values_readable',
            'Whoever can open a pull request in one of the repositories can run code in its instance, and so read the values it takes from this stack as they are. Give those that should not be read another value under environments.preview of flui.yaml, or make them secret.',
          )
        : noteOf(
            'code_runs',
            'Whoever can open a pull request in one of the repositories can run code in its instance. It takes no value from this stack as it is.',
          ),
    );
  }
  if (copy?.toConfirm.length) {
    noted.push(
      noteOf(
        'addresses_left_out',
        'Some addresses lead outside the stack, so the instances go without those variables.',
      ),
    );
  }
  if (next.comment) {
    noted.push(
      noteOf(
        open ? 'comments_open' : 'comments_readable',
        `The comments can be read by whoever can read the repository. They hold the addresses of the instances, and never a value or an output. ${open ? 'Anybody can open those, as this stack has it for its temporary instances.' : 'Those made from now on ask to sign in; one made before keeps the access it has.'}`,
      ),
    );
  }
  if (next.onForcePush === 'recreate') {
    noted.push(
      noteOf(
        'history_data_lost',
        'When the history of a pull request is rewritten, the data in its instance is thrown away and made again, even after a release that may have left it half changed. An instance given data of the original keeps it.',
      ),
    );
  }
  if (builds) {
    noted.push(
      noteOf(
        'build_minutes',
        'The builds use the GitHub Actions minutes of each repository.',
      ),
    );
  }
  noted.push(
    stack.forkPreviews
      ? noteOf(
          'forks_allowed',
          'An administrator allowed pull requests of other repositories on a cluster apart, so what is on here counts for them too. Their instances take nothing from this stack.',
        )
      : noteOf(
          'forks_not_built',
          'Pull requests of other repositories are not built, unless an administrator of Flui allows them for this stack.',
        ),
  );
  if (isOn(next)) {
    noted.push(
      noteOf(
        'in_your_name',
        'What Flui does by itself is done in your name, for as long as you may do it, until somebody else saves these settings.',
      ),
    );
  }
  return noted;
}
