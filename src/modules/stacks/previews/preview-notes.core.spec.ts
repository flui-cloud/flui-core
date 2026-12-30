import type { PreviewNoteDto } from '../dto/stack-previews-plan.dto';
import {
  PREVIEW_NOTE_CODES,
  leftBehindNote,
  noLastBackupNote,
  notCheckedNote,
  openedNote,
  planNotes,
  saidIn,
} from './preview-notes.core';
import { LAST_BACKUPS_MEAN, removalNotes } from './preview-removals.core';
import { PREVIEWS_OFF } from './stack-previews.core';

const GOING = [
  { repository: 'acme/shop', number: 1, backedUp: false, stays: false },
];
const FORKS = { forkPreviews: { clusterId: 'c2' } };
const planned = (over: object = {}): PreviewNoteDto[] =>
  planNotes({
    stack: { forkPreviews: null },
    next: { ...PREVIEWS_OFF },
    copy: null,
    open: false,
    builds: false,
    ...over,
  } as never);
const next = (over: object) => ({ next: { ...PREVIEWS_OFF, ...over } });
const copy = (copiedAsIs: object[], toConfirm: object[] = []) => ({
  copy: { copiedAsIs, toConfirm },
});

const SAID: Array<[string, PreviewNoteDto[], RegExp]> = [
  [
    'left_behind',
    [
      leftBehindNote(
        { number: 1, repository: 'acme/shop' },
        new Date('2027-01-02T03:04:00Z'),
      ),
    ],
    /^Pull request #1 of acme\/shop has an instance.*2027-01-02 03:04 UTC/,
  ],
  ['removes_now', removalNotes(GOING, [], false), /^Saving this removes 1 /],
  ['removes_now', removalNotes(GOING, [], true), /^Saving this removes 1 /],
  ['closed_unknown', removalNotes([], ['#2'], false), /^GitHub does not say/],
  ['no_last_backup', [noLastBackupNote('Why.')], /^No last backup.* Why\.$/],
  ['last_backups', [LAST_BACKUPS_MEAN], /^Before Flui removes an instance/],
  ['not_checked', [notCheckedNote('Why.')], /^Flui could not check.* Why\.$/],
  ['uses_original', [openedNote(['"mail"'])], /uses "mail" through it\.$/],
  ['open_to_anybody', [openedNote([])], /^Anybody who has an address/],
  ['values_readable', planned(copy([{}])), /so read the values it takes/],
  ['code_runs', planned(copy([])), /It takes no value from this stack/],
  ['addresses_left_out', planned(copy([], [{}])), /^Some addresses lead/],
  ['comments_readable', planned(next({ comment: true })), /ask to sign in/],
  [
    'comments_open',
    planned({ ...next({ comment: true }), open: true }),
    /Anybody can open those/,
  ],
  [
    'history_data_lost',
    planned(next({ onForcePush: 'recreate' })),
    /^When the history/,
  ],
  ['build_minutes', planned({ builds: true }), /GitHub Actions minutes/],
  ['forks_allowed', planned({ stack: FORKS }), /^An administrator allowed/],
  ['forks_not_built', planned(), /are not built, unless/],
  ['in_your_name', planned(next({ create: true })), /done in your name/],
];

describe('the code of a note', () => {
  it.each(SAID)('is %s for what it says', (code, noted, words) => {
    expect(noted.filter((n) => words.test(n.message))).toEqual([
      { code, message: expect.any(String) },
    ]);
  });

  it('is said by a sentence, for each there is', () => {
    expect([...new Set(SAID.map(([code]) => code))]).toEqual([
      ...PREVIEW_NOTE_CODES,
    ]);
  });

  it('comes with the notes as they always were, in the same order', () => {
    const noted = planned({ builds: true, ...next({ create: true }) });
    expect(saidIn(noted)).toEqual({
      noted,
      notes: [
        'The builds use the GitHub Actions minutes of each repository.',
        expect.stringMatching(/^Pull requests of other repositories/),
        expect.stringMatching(/^What Flui does by itself/),
      ],
    });
  });
});
