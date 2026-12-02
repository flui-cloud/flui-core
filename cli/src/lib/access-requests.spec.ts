jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { dim: same, bold: same, green: same, yellow: same },
  };
});
jest.mock('@oclif/core', () => ({ Errors: { CLIError: Error } }));

import { lengthOf, requestMinutes } from './access-requests';

describe('the length of an access request', () => {
  it('reads what a person types', () => {
    expect(requestMinutes('90m')).toBe(90);
    expect(requestMinutes('2h')).toBe(120);
    expect(() => requestMinutes('2 days')).toThrow('90m or 2h');
  });

  it('prints it the way it was asked', () => {
    expect(lengthOf(45)).toBe('45 min');
    expect(lengthOf(120)).toBe('2 h');
    expect(lengthOf(90)).toBe('1 h 30 min');
  });
});
