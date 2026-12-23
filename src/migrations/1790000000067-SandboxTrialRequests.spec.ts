import { migrations } from './index';
import { SandboxTrialRequests1790000000067 } from './1790000000067-SandboxTrialRequests';

describe('SandboxTrialRequests1790000000067', () => {
  it('adds the request page and the token fingerprint to the settings row', async () => {
    const sql: string[] = [];
    await new SandboxTrialRequests1790000000067().up({
      query: async (q: string) => {
        sql.push(q);
      },
    } as never);
    expect(sql).toEqual([
      expect.stringContaining('"trialRequestUrl" text'),
      expect.stringContaining('"trialRequestTokenHash" character varying(64)'),
    ]);
  });

  it('runs last, right after the rebuild operation migration', () => {
    const at = migrations.indexOf(SandboxTrialRequests1790000000067);
    expect(migrations[at - 1].name).toBe(
      'InstallationRebuildOperation1790000000066',
    );
    expect(at).toBe(migrations.length - 1);
  });
});
