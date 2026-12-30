jest.mock('chalk', () => {
  const same = (text: string) => text;
  return { __esModule: true, default: { dim: same, bold: same, yellow: same } };
});
jest.mock('ora', () => ({ __esModule: true, default: jest.fn() }));

import BackupStatus from './status';

describe('a database whose newest backup cannot be restored', () => {
  const said = (protection: object | null): string => {
    const lines: string[] = [];
    const command = Object.create(BackupStatus.prototype);
    command.log = (line = '') => lines.push(line);
    command.printWarning(protection);
    return lines.join('\n');
  };
  const warning = {
    message: 'It cannot be restored. Take a new one.',
    detail: 'Why.',
  };
  const policy = { policyId: 'p-db', engineClass: 'database', enabled: true };

  it('is told with the command that takes a new one', () => {
    const files = {
      ...policy,
      policyId: 'p-files',
      engineClass: 'volume_copy',
    };
    const out = said({ warning, policies: [files, policy] });
    expect(out).toContain(warning.message);
    expect(out).toContain('flui backup job run --policy p-db');
  });

  it('is told without a command when nothing backs it up', () => {
    const out = said({ warning, policies: [{ ...policy, enabled: false }] });
    expect(out).toContain(warning.message);
    expect(out).not.toContain('flui');
  });

  it('is not told of any other', () => {
    expect(said({ warning: null, policies: [policy] })).toBe('');
    expect(said(null)).toBe('');
  });
});
