import { ValidateBy, ValidationOptions } from 'class-validator';

const MOST_FIELDS = 20;
const LONGEST_VALUE = 20_000;

export const areCredentialFields = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const values = Object.values(value);
  return (
    values.length > 0 &&
    values.length <= MOST_FIELDS &&
    values.every((v) => typeof v === 'string' && v.length <= LONGEST_VALUE)
  );
};

export const IsCredentialFields = (options?: ValidationOptions) =>
  ValidateBy(
    {
      name: 'isCredentialFields',
      validator: {
        validate: areCredentialFields,
        defaultMessage: () =>
          `fields must hold at most ${MOST_FIELDS} values, each a text of at most ${LONGEST_VALUE} characters`,
      },
    },
    options,
  );
