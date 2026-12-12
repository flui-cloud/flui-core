import { GIVE_BACK_MARK } from '../../../src/modules/infrastructure/clusters/utils/own-server-give-back';
import { giveBackGuideLines, giveBackOverSsh } from './own-server-give-back';

interface ExecCall {
  keyPath: string;
  command: string;
}

function ssh(opens: string | null, exec: () => Promise<string>) {
  const calls: ExecCall[] = [];
  return {
    calls,
    existingKeyThatOpens: jest.fn().mockResolvedValue(opens),
    sshExecWithKey: jest.fn(async (call: ExecCall) => {
      calls.push(call);
      return exec();
    }),
  };
}

describe('giving a server back from the person’s computer', () => {
  const target = { host: '203.0.113.10', port: 22, user: 'root' };

  it('runs the script as root over a key that already opens the server', async () => {
    const s = ssh('/home/me/.ssh/id_ed25519', async () => GIVE_BACK_MARK.done);

    const result = await giveBackOverSsh(s as never, target);

    expect(result.outcome).toBe('given-back');
    const call = s.calls[0];
    expect(call.keyPath).toBe('/home/me/.ssh/id_ed25519');
    expect(call.command).toMatch(/\| base64 -d \| sh$/);
  });

  it('uses sudo without a prompt for another user, and says when it needs one', async () => {
    const s = ssh('/k', async () => {
      throw new Error('Command failed: sudo: a password is required');
    });

    const result = await giveBackOverSsh(s as never, {
      ...target,
      user: 'ubuntu',
    });

    expect(s.calls[0].command).toMatch(/\| sudo -n sh$/);
    expect(result).toEqual({
      outcome: 'failed',
      problem:
        'ubuntu needs sudo without a password for this. Run the command on the server instead: drop --run to print it.',
    });
  });

  it('adds nothing to a server no key of this computer opens', async () => {
    const s = ssh(null, async () => '');
    const result = await giveBackOverSsh(s as never, target);
    expect(result.outcome).toBe('failed');
    expect(result.problem).toContain('drop --run to print it');
    expect(s.sshExecWithKey).not.toHaveBeenCalled();
  });

  it('prints the one line to paste on the server', () => {
    const lines = giveBackGuideLines();
    expect(
      lines.some((l) => /^ {4}echo '.+' \| base64 -d \| sudo sh$/.test(l)),
    ).toBe(true);
  });
});
