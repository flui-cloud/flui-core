import { assertSameAmounts } from './same-amounts.util';

describe('the amounts a person said yes to', () => {
  const proposed = {
    requests: { cpu: null, memory: '256Mi' },
    limits: { memory: '1Gi' },
  };

  it('are applied when they are still the proposed ones', () => {
    expect(() =>
      assertSameAmounts(
        { requests: { memory: '256Mi' }, limits: { memory: '1Gi' } },
        proposed,
      ),
    ).not.toThrow();
  });

  it.each([
    [{ requests: { memory: '256Mi' }, limits: { memory: '512Mi' } }],
    [{ limits: { memory: '1Gi' } }],
    [
      {
        requests: { cpu: '2', memory: '256Mi' },
        limits: { memory: '1Gi' },
      },
    ],
  ])('are refused when anything differs or is left unsaid', (shown) => {
    expect(() => assertSameAmounts(shown, proposed)).toThrow(/no longer/);
  });
});
