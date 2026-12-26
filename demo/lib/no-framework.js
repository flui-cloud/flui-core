'use strict';
// The example world names a few DTO classes and nothing they do: their
// decorators are replaced by this, so the framework is not loaded twice.
const nothing = () => () => undefined;
module.exports = new Proxy(
  {},
  {
    get: (_, key) => {
      if (key === '__esModule') return false;
      if (
        typeof key === 'string' &&
        /^(PartialType|PickType|OmitType|IntersectionType)$/.test(key)
      )
        return () => class {};
      return /Exception$/.test(String(key)) ? class extends Error {} : nothing;
    },
  },
);
