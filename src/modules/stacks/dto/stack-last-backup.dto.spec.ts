import { previewsClause } from '../previews/stack-previews.core';
import { lastBackupClause, saysLastBackup } from './stack-last-backup.dto';

it.each<[unknown, boolean, RegExp | null]>([
  [undefined, false, null],
  [null, false, null],
  [{}, false, null],
  [{ lastBackup: null }, false, null],
  [{ lastBackup: true }, true, /^after a last backup/],
  [{ lastBackup: false }, true, /^without a last backup/],
  [{ lastBackup: 'yes' }, true, /^after a last backup/],
])('asks a person each time a last backup is named: %j', (body, asks, says) => {
  expect(saysLastBackup(body)).toBe(asks);
  if (says) expect(lastBackupClause(body)).toMatch(says);
  else expect(lastBackupClause(body)).toBeUndefined();
});

it('says in the question about the settings that backups are made', () => {
  expect(previewsClause({ create: true })).toBeUndefined();
  expect(previewsClause({ create: true, lastBackup: true })).toMatch(
    /back up the databases/,
  );
});
