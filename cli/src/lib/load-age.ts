// age-encryption is ESM-only; the Function indirection keeps a genuine dynamic
// import that survives the tsc→CommonJS rewrite.
type AgeModule = typeof import('age-encryption');
export const loadAge = new Function(
  'return import("age-encryption")',
) as () => Promise<AgeModule>;
