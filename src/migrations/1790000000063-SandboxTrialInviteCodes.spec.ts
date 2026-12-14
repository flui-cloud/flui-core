import { migrations } from './index';
import { SandboxTrialInviteCodes1790000000063 } from './1790000000063-SandboxTrialInviteCodes';

describe('SandboxTrialInviteCodes1790000000063', () => {
  it('adds a unique invitation code hash to trials, and removes it on the way down', async () => {
    const up: string[] = [];
    await new SandboxTrialInviteCodes1790000000063().up({
      query: async (q: string) => {
        up.push(q);
      },
    } as never);
    expect(up[0]).toContain('ADD COLUMN IF NOT EXISTS "inviteCodeHash"');
    expect(up[1]).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "uq_sandbox_trials_invite_code"',
    );

    const down: string[] = [];
    await new SandboxTrialInviteCodes1790000000063().down({
      query: async (q: string) => {
        down.push(q);
      },
    } as never);
    expect(down[1]).toContain('DROP COLUMN IF EXISTS "inviteCodeHash"');
  });

  it('runs last, right after guests leave the showcase', () => {
    const at = migrations.indexOf(SandboxTrialInviteCodes1790000000063);
    expect(migrations[at - 1].name).toBe('GuestsLeaveShowcase1790000000062');
    expect(at).toBe(migrations.length - 1);
  });
});
