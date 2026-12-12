jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { bold: same, cyan: same, dim: same, red: same },
  };
});
jest.mock('ora', () => ({ __esModule: true, default: () => ({}) }));

import { installGuideLines } from './owned-host-install-command';

describe('the guide printed with an install command', () => {
  const issued = {
    command: 'curl -fsSL "https://api.example/x" | sudo bash',
    remoteCommand: `ssh root@203.0.113.10 'curl -fsSL "https://api.example/x" | bash'`,
    expiresAt: '2026-12-12T13:45:00Z',
    host: '203.0.113.10',
  };
  const text = (lines: string[]) => lines.join('\n');

  it('starts from the person computer, then the server, then this CLI', () => {
    const guide = text(installGuideLines(issued, 'edge'));
    const fromComputer = guide.indexOf(issued.remoteCommand);
    const onServer = guide.indexOf(issued.command);
    const withCli = guide.indexOf('flui cluster install-command edge --run');

    expect(fromComputer).toBeGreaterThan(-1);
    expect(onServer).toBeGreaterThan(fromComputer);
    expect(withCli).toBeGreaterThan(onServer);
    expect(guide).toContain('203.0.113.10');
  });

  it('offers only the server when the cluster names none to reach', () => {
    const guide = text(
      installGuideLines({ ...issued, remoteCommand: null, host: null }, 'edge'),
    );

    expect(guide).not.toContain('From your computer');
    expect(guide).toContain('On the server, as root');
    expect(guide).toContain(issued.command);
  });
});
