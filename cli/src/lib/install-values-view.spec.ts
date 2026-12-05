jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { green: same, yellow: same, dim: same, bold: same },
  };
});

import { parseSetFlags, renderConfirm } from './install-values-view';

const strip = (lines: string[]) => lines.join('\n');

describe('parseSetFlags', () => {
  it('reads NAME=value pairs, keeping what follows the first equals sign', () => {
    expect(
      parseSetFlags(['FLUI_BASE_DOMAIN=cloud.example.com', 'A_B=x=y']),
    ).toEqual({
      values: { FLUI_BASE_DOMAIN: 'cloud.example.com', A_B: 'x=y' },
      errors: [],
    });
  });

  it('names a pair that is not NAME=value', () => {
    expect(parseSetFlags(['lower=x', 'NOVALUE=', 'PLAIN']).errors).toEqual([
      '"lower=x" is not NAME=value',
      '"NOVALUE=" is not NAME=value',
      '"PLAIN" is not NAME=value',
    ]);
  });
});

describe('renderConfirm', () => {
  const result = {
    clusterId: 'c1',
    confirmed: { FLUI_BASE_DOMAIN: 'cloud.example.com' },
    refused: {},
    seen: { FLUI_BASE_DOMAIN: ['cloud.example.com', 'example.org'] },
    written: false,
  };

  it('shows the value beside what the cluster shows, and the command that records it', () => {
    const text = strip(
      renderConfirm(result, ['FLUI_BASE_DOMAIN=cloud.example.com']),
    );
    expect(text).toContain('FLUI_BASE_DOMAIN');
    expect(text).toContain(
      'seen on the cluster: cloud.example.com, example.org',
    );
    expect(text).toContain(
      'flui env install-values --set FLUI_BASE_DOMAIN=cloud.example.com --apply',
    );
  });

  it('records nothing while a value is refused', () => {
    const text = strip(
      renderConfirm(
        {
          ...result,
          confirmed: {},
          refused: { POSTGRES_PASSWORD: 'a secret' },
        },
        ['POSTGRES_PASSWORD=x'],
      ),
    );
    expect(text).toContain('a secret');
    expect(text).toContain('Nothing recorded');
    expect(text).not.toContain('--apply');
  });

  it('says it was recorded', () => {
    expect(strip(renderConfirm({ ...result, written: true }, []))).toContain(
      'Recorded as confirmed by you.',
    );
  });
});
