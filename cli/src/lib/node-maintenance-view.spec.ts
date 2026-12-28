jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});

import type { NodeMaintenanceView } from 'src/modules/node-maintenance/node-status.core';
import { clusterIsolationLine } from './node-maintenance-view';

const line = (serverIsolation?: object) =>
  clusterIsolationLine({ serverIsolation } as NodeMaintenanceView);

describe('whether applications of the same server are kept apart', () => {
  it('is claimed only when every server confirms it', () => {
    expect(line({ choice: 'on', confirmed: true })).toContain(
      'confirmed by every server',
    );
    expect(line({ choice: 'on', confirmed: false })).toContain(
      'not every server confirms it yet',
    );
  });

  it('names guest areas, and what turns it on, where nobody decided', () => {
    const text = line({ choice: 'undecided', confirmed: false });
    expect(text).toContain('guest areas');
    expect(text).toContain('flui env maintenance isolation on');
  });

  it('says nothing about an API that does not report it', () => {
    expect(line()).toBeNull();
  });
});
