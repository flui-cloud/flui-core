import type { LeftoverDto } from 'src/modules/leftovers/leftovers.dto';
import { leftoversLines } from './leftovers-view';

jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { bold: same, dim: same, green: same, yellow: same },
  };
});

const left = (more: Partial<LeftoverDto> = {}): LeftoverDto => ({
  kind: 'application-parts',
  id: 'a1',
  name: 'shop',
  space: 'p-web',
  parts: ['Deployment/shop'],
  holdsData: null,
  reason: 'It was deleted.',
  suggestion: 'Look at it first.',
  ...more,
});
const said = (more: object, leftovers: LeftoverDto[] = []) =>
  leftoversLines([
    {
      clusterId: 'c1',
      clusterName: 'one',
      verified: true,
      leftovers,
      ...more,
    },
  ]).join('\n');

describe('what was left behind, on the screen', () => {
  it('is said with why and what to do about it', () => {
    const text = said({}, [left()]);
    expect(text).toContain('shop');
    expect(text).toContain('in p-web — parts of an application');
    expect(text).toContain('Parts: Deployment/shop');
    expect(text).toContain('It was deleted.');
    expect(text).toContain('Look at it first.');
  });

  it.each([
    [true, 'may hold data'],
    [false, 'holds no data'],
    [null, 'not known whether it holds data'],
  ])('says %s about its data as it is', (holdsData, says) => {
    expect(said({}, [left({ holdsData })])).toContain(says);
  });

  it('never calls a cluster clean that could not be read', () => {
    const text = said({ verified: false, note: 'It did not answer.' });
    expect(text).toContain('could not be read');
    expect(text).toContain('It did not answer.');
    expect(text).not.toContain('Nothing was left behind');
    expect(said({})).toContain('Nothing was left behind');
  });

  it('shows a kind it does not know by its name', () => {
    expect(said({}, [left({ kind: 'later' as never })])).toContain('later');
  });
});
