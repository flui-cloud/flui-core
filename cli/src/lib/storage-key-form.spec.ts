const select = jest.fn();
const collect = jest.fn();
let person = true;
jest.mock('./prompts', () => ({
  selectWithArrows: (...args: unknown[]) => select(...args),
}));
jest.mock('./collected-answers', () => ({
  canAsk: () => person,
  collectAnswers: (...args: unknown[]) => collect(...args),
}));

import { StorageKeyForm, askStorageKey, regionLabel } from './storage-key-form';

const FORM: StorageKeyForm = {
  provider: 'acme',
  name: 'Acme Boxes',
  fields: [],
  defaultRegion: 'west',
  regions: [
    { id: 'east', name: 'East', price: '0.025 USD per GB a month' },
    { id: 'west', name: 'West' },
  ],
};
const ask = (region?: string) =>
  askStorageKey(FORM, { stdin: false, region }, () => undefined);

beforeEach(() => {
  person = true;
  select.mockReset().mockResolvedValue(1);
  collect.mockReset().mockResolvedValue({ accessKey: 'A', secretKey: 'S' });
});

describe('asking for a storage key', () => {
  it('asks where, with the prices, the usual place first', async () => {
    expect(await ask()).toEqual({
      accessKey: 'A',
      secretKey: 'S',
      region: 'east',
    });
    expect(select).toHaveBeenCalledWith(expect.stringContaining('Acme Boxes'), [
      { label: 'West (west)' },
      { label: 'East (east), 0.025 USD per GB a month before tax' },
    ]);
  });

  it('asks nothing when it was said, or when nobody is there', async () => {
    expect((await ask('east')).region).toBe('east');
    person = false;
    expect((await ask()).region).toBe('west');
    expect(select).not.toHaveBeenCalled();
  });

  it('leaves the place out where the installation has none to offer', async () => {
    const form = { ...FORM, regions: [], defaultRegion: undefined };
    expect(
      await askStorageKey(form, { stdin: false }, () => undefined),
    ).toEqual({ accessKey: 'A', secretKey: 'S' });
  });

  it('says which place has to be turned on first', () => {
    expect(regionLabel({ id: 'moon', name: 'Moon', optIn: true })).toBe(
      'Moon (moon), turn it on in your account first',
    );
  });

  it('sends the other fields apart from the key', async () => {
    collect.mockResolvedValue({ accessKey: 'A', secretKey: 'S', space: 'x' });
    expect((await ask('east')).settings).toEqual({ space: 'x' });
  });

  it('stops before the key when no place is chosen', async () => {
    select.mockResolvedValue(-1);
    await expect(ask()).rejects.toThrow('No key was connected');
    expect(collect).not.toHaveBeenCalled();
  });
});
