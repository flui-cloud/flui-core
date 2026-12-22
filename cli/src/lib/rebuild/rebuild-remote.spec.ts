import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  rebuildView,
  reportStep,
  RebuildOperationState,
} from 'src/modules/backups/utils/platform-rebuild.util';
import { RebuildJournal, RebuildRecord } from './rebuild-record';
import {
  RebuildOnInstallation,
  adoptRebuild,
  reportDoneSteps,
  reportFailedStep,
} from './rebuild-remote';

jest.mock('../backup-client', () => ({ BackupClient: {} }));

const LOST = '0b6f1f9e-2f7a-4c53-9a43-8f1d2a0c5e11';

class FakeInstallation implements RebuildOnInstallation {
  reported: Array<[string, string | undefined]> = [];
  state: RebuildOperationState = {
    id: 'rb-20261221-abcdef',
    lostClusterId: LOST,
    takenAt: null,
    done: { apply: '2026-12-21T09:00:00.000Z' },
  };
  async current() {
    return rebuildView({
      id: 'op-1',
      status: 'IN_PROGRESS',
      startedAt: '2026-12-21T09:00:00Z',
      resourceId: 'new-cluster',
      metadata: { rebuild: this.state },
    });
  }
  async report(_id: string, step: string, error?: string) {
    this.reported.push([step, error]);
    this.state = reportStep(this.state, step as never, {
      error,
      at: new Date(),
    }).state;
    return this.current();
  }
}

const record = (steps: RebuildRecord['steps']): RebuildRecord => ({
  id: 'rb-1',
  startedAt: 't',
  steps,
});

describe('the rebuild on the new installation', () => {
  it('records there the steps done here, only once', async () => {
    const installation = new FakeInstallation();
    const local = record({
      find: { at: 't' },
      apply: { at: 't' },
      login: { at: 't' },
      zones: { at: 't' },
    });
    await reportDoneSteps(installation, local);
    expect(installation.reported).toEqual([
      ['login', undefined],
      ['zones', undefined],
    ]);
    await reportDoneSteps(installation, local);
    expect(installation.reported).toHaveLength(2);
  });

  it('records a failure only for a step the installation keeps', async () => {
    const installation = new FakeInstallation();
    await reportFailedStep(installation, 'open', 'wrong passphrase');
    await reportFailedStep(installation, 'plan', 'no room');
    expect(installation.reported).toEqual([['plan', 'no room']]);
  });

  it('says nothing when the installation does not know this computer yet', async () => {
    const refusing: RebuildOnInstallation = {
      current: () => Promise.reject(new Error('401')),
      report: jest.fn(),
    };
    await expect(
      reportDoneSteps(refusing, record({ login: { at: 't' } })),
    ).resolves.toBeNull();
    await expect(
      reportFailedStep(refusing, 'login', 'x'),
    ).resolves.toBeUndefined();
  });

  it('takes over on another computer, with what the later steps need', async () => {
    const journal = new RebuildJournal(
      fs.mkdtempSync(path.join(os.tmpdir(), 'flui-rebuild-')),
    );
    const view = await new FakeInstallation().current();
    const adopted = adoptRebuild(journal, view, 'rebuilt');
    expect(adopted.id).toBe('rb-20261221-abcdef');
    expect(Object.keys(adopted.steps)).toEqual([
      'find',
      'open',
      'create',
      'apply',
    ]);
    expect(adopted.steps.open?.facts).toEqual({ installation: LOST });
    expect(adopted.steps.create?.facts).toEqual({
      profile: 'rebuilt',
      clusterId: 'new-cluster',
    });
    expect(journal.active()?.id).toBe('rb-20261221-abcdef');
  });
});
