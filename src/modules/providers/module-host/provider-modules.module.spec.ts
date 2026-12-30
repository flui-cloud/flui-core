import { moduleUser } from './provider-modules.module';

describe('the user modules run as', () => {
  it('is the one of the image', () => {
    expect(moduleUser('10010', 0)).toBe(10010);
  });

  it('is never root, even when nothing says who', () => {
    expect(moduleUser(undefined, 0)).toBe(65534);
    expect(moduleUser('0', 0)).toBe(65534);
    expect(moduleUser('-1', 0)).toBe(65534);
  });

  it('stays the current one where Flui itself is not root', () => {
    expect(moduleUser(undefined, 501)).toBeUndefined();
    expect(moduleUser('10010', 501)).toBeUndefined();
  });
});
