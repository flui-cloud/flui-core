import type { StackSnapshot } from '../../core/stack-snapshot.core';
import { codedWords } from '../../testing/copy-note-words';
import { momentsIn, notesFor, replacedIn } from './real-data-notes.core';

const part = (label: string, image: string, volumes: object[] = []) => ({
  applicationId: label,
  label,
  image: { ref: image, containers: [] },
  configuration: { volumes, env: [] },
  variables: [] as object[],
  addresses: [] as object[],
  jobs: [],
});
const DISK = [{ name: 'data' }];

describe('what copying again takes away', () => {
  const said = (components: object[], uncheckedBackups: string[] = []) =>
    codedWords(
      replacedIn({ uncheckedBackups }, {
        components,
        installs: [],
      } as unknown as StackSnapshot),
    );

  it('is every volume, whatever is on it, and what a database keeps in memory', () => {
    expect(
      said([
        part('db', 'postgres:17', DISK),
        part('files', 'ghcr.io/acme/files:1', DISK),
        part('cache', 'redis:8'),
        part('api', 'ghcr.io/acme/api:1'),
      ]),
    ).toEqual([
      'What is in "db", "files", "cache" of this copy now is removed first, and does not come back.',
    ]);
  });

  it('is not said again of what is said with its backup, nor where there is none', () => {
    const db = part('db', 'postgres:17', DISK);
    const other = part('other', 'postgres:17', DISK);
    expect(said([db, other], ['db'])).toEqual([
      expect.stringContaining('What is in "other" of this copy'),
    ]);
    expect(said([db], ['db'])).toEqual([]);
    expect(said([part('api', 'ghcr.io/acme/api:1')])).toEqual([]);
  });
});

it('says what is not of the moment of a backup, and which keys may not fit it', () => {
  const events = part('events', 'nats:2.15-alpine', DISK);
  Object.assign(events.configuration, {
    labels: { 'flui.cloud/db-engine': 'nats' },
  });
  const said = codedWords(
    momentsIn(
      {
        databases: [
          { name: 'db', backup: { dataAt: new Date('2027-01-02T03:04:05Z') } },
        ],
        keys: [{ use: 'original' }],
      } as never,
      { components: [events] } as never,
    ),
  );
  expect(said).toEqual([
    expect.stringMatching(/^The tables of "db" are as they were then/),
    'What is set up in "events" is as it is now.',
    expect.stringMatching(/^The keys of the original are those it has today/),
  ]);
});

it('says what starts empty because it was in memory only', () => {
  const snapshot = {
    components: [part('cache', 'redis:8')],
    installs: [] as object[],
  };
  const said = codedWords(
    notesFor(
      { snapshot, versions: [] } as never,
      { keys: [], startsEmpty: [], databases: [], notAnonymized: [] } as never,
      false,
      false,
    ),
  );
  expect(said).toContain(
    '"cache" keeps its data in memory only, so in the copy it starts empty.',
  );
});
