import {
  digestLines,
  renderDigestMail,
  DigestAlert,
} from './email-digest.core';

const alert = (
  over: Partial<DigestAlert['event']> = {},
  topic: DigestAlert['topic'] = 'servers',
): DigestAlert => ({
  topic,
  event: {
    alertname: 'FluiNodeDown',
    annotations: { summary: 'worker-1 is not reporting' },
    nodeInstance: 'worker-1',
    severity: 'critical',
    startsAt: new Date('2026-01-05T08:00:00Z'),
    status: 'resolved',
    ...over,
  },
});

describe('the daily email', () => {
  it('has one line for the same trouble in the same place, with the latest words', () => {
    const lines = digestLines([
      alert({
        startsAt: new Date('2026-01-05T10:00:00Z'),
        annotations: { summary: '31 failed sign-ins to worker-1' },
      }),
      alert({ annotations: { summary: '12 failed sign-ins to worker-1' } }),
      alert({ nodeInstance: 'worker-2', status: 'firing' }),
    ]);
    expect(lines.map((l) => [l.headline, l.times, l.open])).toEqual([
      ['worker-1 is not reporting', 1, true],
      ['31 failed sign-ins to worker-1', 2, false],
    ]);
  });

  it('says how much, what is still open and where to change it', () => {
    const { subject, text, html } = renderDigestMail(
      [
        alert(),
        alert({ status: 'firing', startsAt: new Date('2026-01-05T09:00:00Z') }),
      ],
      'https://app.example.test',
    );
    expect(subject).toBe(
      '[example.test] Today: 2 alerts since your last daily email',
    );
    expect(text).toContain(
      'Servers, disks and databases: worker-1 is not reporting · 2 times · last 5 Jan 2026, 09:00 UTC · still open',
    );
    expect(text).toContain(
      'Turn off emails like this: https://app.example.test/account/notifications?about=servers',
    );
    expect(html).toContain('1 still open');
  });

  it('opens the whole page when it is about several kinds, and stops at twenty lines', () => {
    const many = Array.from({ length: 23 }, (_, i) =>
      alert({ nodeInstance: `worker-${i}` }),
    );
    const { text } = renderDigestMail(
      [...many, alert({ applicationSlug: 'shop' }, 'applications')],
      'https://app.example.test',
    );
    expect(text).toContain('Applications: shop: worker-1 is not reporting');
    expect(text).toContain('4 more in your Inbox');
    expect(text).toMatch(/account\/notifications$/);
  });
});
