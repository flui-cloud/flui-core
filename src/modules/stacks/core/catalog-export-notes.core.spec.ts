import { catalogExportNotes } from './catalog-export-notes.core';

type Args = Parameters<typeof catalogExportNotes>;

const notes = (env: object[]) =>
  catalogExportNotes(
    { displayName: 'umami' } as Args[0],
    [{ env }] as unknown as Args[1],
    {} as Args[2],
    [],
  );
const link = (name: string) => ({ name, source: 'link', secret: true });

describe('What the file of a stack leaves out of a catalog installation', () => {
  it('says nothing of the address a database carries for itself', () => {
    expect(
      notes([link('FLUI_CONNECTION_URL'), link('FLUI_DIRECT_URL')]),
    ).toEqual([]);
  });

  it('says what the installation is connected to', () => {
    expect(notes([link('FLUI_DIRECT_URL'), link('NATS_URL')])).toEqual([
      'What "umami" is connected to is not in the file: connect it again after the import.',
    ]);
  });
});
