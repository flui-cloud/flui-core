import { HISTORY_HEADER, historyRows, tableOf } from './alert-history';

describe('flui alerts history rows', () => {
  const alerts = [
    {
      status: 'firing',
      alertname: 'FluiNodeLoginFromNewAddress',
      severity: 'warning',
      summary: 'Someone signed in to master-1 from an address nobody knows',
      node_instance: 'master-1',
      starts_at: '2026-12-04T20:56:00.008Z',
      ends_at: null,
    },
    {
      status: 'resolved',
      alertname: 'FluiNodeDown',
      severity: null,
      summary: 'x'.repeat(80),
      node_instance: null,
      starts_at: '2026-12-04T10:00:00.000Z',
      ends_at: '2026-12-04T10:05:00.000Z',
    },
  ];

  it('says when, in what state and where, and shortens a long summary', () => {
    const rows = historyRows(alerts);
    expect(rows[0]).toEqual([
      '2026-12-04 20:56',
      'firing',
      'warning',
      'FluiNodeLoginFromNewAddress',
      'master-1',
      'Someone signed in to master-1 from an address nobody knows',
    ]);
    expect(rows[1].slice(0, 5)).toEqual([
      '2026-12-04 10:00',
      'resolved 2026-12-04 10:05',
      '-',
      'FluiNodeDown',
      '-',
    ]);
    expect(rows[1][5]).toHaveLength(60);
  });

  it('pads every column but the last', () => {
    const table = tableOf(HISTORY_HEADER, historyRows(alerts)).split('\n');
    expect(table).toHaveLength(3);
    expect(table[0].startsWith('STARTED (UTC)     STATUS')).toBe(true);
  });
});
