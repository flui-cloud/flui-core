import { tellableLog, whyNotLoaded } from './logical-dump-load.util';

describe('what is said of a backup that was not loaded', () => {
  it('has no word of what is in the database', () => {
    const said = tellableLog(
      [
        'pg_restore: error: COPY failed for table "users": ERROR:  duplicate key value',
        'DETAIL:  Key (email)=(anna@acme.com) already exists.',
        'CONTEXT:  COPY users, line 1: "1 anna@acme.com"',
        "INSERT INTO `users` VALUES (1,'anna@acme.com')",
      ].join('\n'),
    );
    expect(said).toContain('duplicate key');
    expect(said).not.toContain('anna@acme.com');
  });

  it.each([
    ['ERROR 1114 (HY000) at line 40: The table `items` is full', /no room/],
    ['could not extend file "base/1/2": No space left on device', /no room/],
    ['FLUI_LOAD_INCOMPLETE', /damaged or incomplete/],
    ['pg_restore: error: could not read from input file: end of file', /damag/],
    ['gzip: stdin: unexpected end of file', /damaged or incomplete/],
    ['ERROR:  extension "vector" is not available', /extension vector/],
  ])('%s', (log, words) => {
    expect(whyNotLoaded(log)).toMatch(words);
  });

  it.each([
    [
      'failed to authenticate decrypted block - bad password?',
      /damaged or incomplete/,
    ],
    ['Failed to cat: object not found', /no longer in its storage/],
    ['error listing: directory not found', /no longer in its storage/],
    ['read tcp 10.0.0.1:443: i/o timeout', /storage stopped answering/],
    ['', /storage stopped answering/],
  ])(
    'says why it was not read whole, when whoever read it knows: %s',
    (fetched, words) => {
      expect(whyNotLoaded('FLUI_LOAD_UNREAD', fetched)).toMatch(words);
      expect(whyNotLoaded('ERROR:  syntax error', fetched)).toBeNull();
    },
  );

  it('leaves the rest to the log', () => {
    expect(whyNotLoaded('ERROR:  syntax error')).toBeNull();
  });
});
