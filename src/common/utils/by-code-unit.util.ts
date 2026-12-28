/** The order of a plain `sort()`, said aloud: the same in every language, so what is hashed or compared from it is too. */
export const byCodeUnit = (a: string, b: string): number =>
  a < b ? -1 : Number(a > b);
