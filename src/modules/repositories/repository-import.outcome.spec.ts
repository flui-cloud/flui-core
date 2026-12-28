import { repositoriesImported } from './repository-import.outcome';

it('counts what was connected and what was not', () => {
  expect(repositoriesImported({ imported: 2, skipped: 1, failed: 0 })).toEqual({
    state: 'succeeded',
    says: '2 repositories connected. 1 already connected.',
  });
  expect(
    repositoriesImported({
      imported: 1,
      skipped: 0,
      failed: 1,
      errors: ['acme/web: not found'],
    }),
  ).toEqual({
    state: 'failed',
    reason: 'partly_done',
    says: '1 repository could not be connected, 1 connected. acme/web: not found',
  });
});
