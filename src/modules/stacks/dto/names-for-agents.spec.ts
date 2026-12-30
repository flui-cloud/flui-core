import 'reflect-metadata';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Sensitivity } from '../../mask/constants/sensitivity';
import {
  SENSITIVITY_FIELDS_KEY,
  SENSITIVITY_METADATA_KEY,
  SENSITIVITY_SCREEN_ONLY_KEY,
} from '../../mask/decorators/sensitivity.decorator';

type DtoClass = { name: string; prototype: object };

const classes: DtoClass[] = fs
  .readdirSync(__dirname)
  .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
  .flatMap((file) =>
    Object.values(
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require(path.join(__dirname, file)) as Record<string, unknown>,
    ),
  )
  .filter(
    (value): value is DtoClass =>
      typeof value === 'function' && !!value.prototype,
  );

describe('the names of a stack, as an agent reads them', () => {
  const names = classes.flatMap((dto) =>
    (
      (Reflect.getMetadata(SENSITIVITY_FIELDS_KEY, dto.prototype) ??
        []) as string[]
    )
      .filter(
        (field) =>
          Reflect.getMetadata(
            SENSITIVITY_METADATA_KEY,
            dto.prototype,
            field,
          ) === Sensitivity.TENANT_IDENTITY,
      )
      .map((field) => ({
        field: `${dto.name}.${field}`,
        kept: Reflect.getMetadata(
          SENSITIVITY_SCREEN_ONLY_KEY,
          dto.prototype,
          field,
        ),
      })),
  );

  it('are the real ones, since it names a component by them in its next call', () => {
    expect(names.length).toBeGreaterThan(50);
    expect(names.filter((n) => !n.kept).map((n) => n.field)).toEqual([]);
  });
});
