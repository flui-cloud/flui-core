import { RemovalPreview } from './services/cli-app.service';
import { removalImpact, removalServices } from './removal-impact';

const preview = (over: Partial<RemovalPreview> = {}): RemovalPreview => ({
  removes: 'application',
  label: 'Delete shop',
  applications: [],
  volumes: [],
  totalBytes: 0,
  totalLabel: '0 B',
  volumesKnown: true,
  dataWarning: null,
  snapshotOffer: [],
  ...over,
});
const db = {
  serviceName: 'db',
  block: 'postgresql',
  applicationName: 'pg',
  installId: 'i-1',
};
const text = (p: RemovalPreview | null) =>
  removalImpact(p)
    .map((line) => line.text)
    .join('\n');

describe('what flui app delete says it removes', () => {
  it('names the databases with no volume counted', () => {
    const out = text(
      preview({
        snapshotOffer: [db],
        dataWarning: 'This also removes "db" (postgresql).',
      }),
    );
    expect(out).toContain('This also removes "db" (postgresql).');
    expect(out).toContain('db (postgresql)');
    expect(out).not.toContain('No persistent volume');
  });

  it('names them, and what stays, also when the volumes are not known', () => {
    const out = text(
      preview({
        volumesKnown: false,
        snapshotOffer: [db],
        dataWarning: 'This also removes "db" (postgresql).',
        keptNote: '"cache" (redis) stays, because reports uses it too.',
      }),
    );
    expect(out).toContain('could not be read');
    expect(out).toContain('This also removes "db" (postgresql).');
    expect(out).toContain('reports uses it too');
  });

  it('says there is nothing to lose only when that is known', () => {
    expect(text(preview())).toContain('No persistent volume');
    expect(text(null)).toContain('not known to be none');
  });

  it('leaves the databases when it could not name them, and says so', () => {
    expect(removalServices(null)).toEqual([]);
    expect(text(null)).toContain('they are left in place');
    expect(text(preview({ volumesKnown: false }))).not.toContain(
      'they are left in place',
    );
  });

  it('gives back the ids of what it named, and no other', () => {
    expect(removalServices(preview({ snapshotOffer: [db] }))).toEqual(['i-1']);
    expect(removalServices(preview())).toEqual([]);
    expect(
      removalServices(preview({ snapshotOffer: [{ ...db, installId: null }] })),
    ).toEqual([]);
  });
});
