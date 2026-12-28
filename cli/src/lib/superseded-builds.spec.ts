import { SupersededBuild, supersededLines } from './superseded-builds';

const app: SupersededBuild = {
  applicationId: 'a1',
  name: 'shop',
  branch: 'main',
  running: { imageRef: 'i:1', commitSha: '1111111aaaa', finishedAt: null },
  newest: { imageRef: 'i:2', commitSha: '2222222bbbb', finishedAt: null },
  lastRelease: {
    at: '2026-01-01T10:00:00Z',
    rollback: false,
    by: null,
    origin: 'push',
  },
};
const text = (more: Partial<SupersededBuild> = {}) =>
  supersededLines([{ ...app, ...more }]).join('\n');
const released = (more: object) =>
  text({ lastRelease: { ...app.lastRelease!, ...more } });

describe('the applications that run a superseded build', () => {
  it('are shown with both commits', () => {
    expect(text()).toContain('1111111');
    expect(text()).toContain('2222222');
    expect(text()).toContain('automatic, after a push');
    expect(text()).toContain('flui app redeploy shop 2');
  });

  it('are redeployed by tag when the image is known by its content too', () => {
    const imageRef = `ghcr.io/acme/shop:2@sha256:${'a'.repeat(64)}`;
    expect(text({ newest: { ...app.newest, imageRef } })).toContain(
      'flui app redeploy shop 2',
    );
  });

  it('say what is not known instead of guessing', () => {
    expect(text({ running: null })).toContain('Running:      not known');
    expect(text({ lastRelease: null })).toContain('Last release: not known');
    expect(released({ origin: null })).toContain('by somebody not known');
  });

  it('tell apart one that somebody took back on purpose', () => {
    expect(released({ rollback: true, by: 'Ada', origin: 'user' })).toContain(
      'went back to an earlier version, by Ada',
    );
  });

  it('are none when all are up to date', () => {
    expect(supersededLines([])).toHaveLength(1);
  });
});
