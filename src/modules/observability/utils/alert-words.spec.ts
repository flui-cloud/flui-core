import { alertInWords, ruleInWords } from './alert-words';

describe('an alert in words', () => {
  it('writes the name of a rule as a person would', () => {
    expect(ruleInWords('FluiBackupFailed')).toBe('Backup failed');
    expect(ruleInWords('FluiNodeLoginFromNewAddress')).toBe(
      'Node login from new address',
    );
    expect(ruleInWords('FluiSandboxCpuAtLimit')).toBe('Sandbox CPU at limit');
    expect(ruleInWords('Watchdog')).toBe('Watchdog');
  });

  it('leads with what happened and keeps the reason apart', () => {
    const say = (annotations?: Record<string, string>) =>
      alertInWords({ alertname: 'FluiBackupFailed', annotations } as never);
    expect(say({ summary: 'Backup "daily" failed: access denied' })).toEqual({
      headline: 'Backup "daily" failed',
      more: 'access denied',
    });
    expect(
      say({
        summary: 'Node n1 is not reporting',
        description: 'Five minutes.',
      }),
    ).toEqual({ headline: 'Node n1 is not reporting', more: 'Five minutes.' });
    expect(say()).toEqual({ headline: 'Backup failed', more: null });
  });
});
