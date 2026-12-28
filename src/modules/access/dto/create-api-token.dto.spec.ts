import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateApiTokenDto } from './create-api-token.dto';

const problems = (purpose?: string) =>
  validateSync(
    plainToInstance(CreateApiTokenDto, {
      provider: 'hetzner',
      token: 't'.repeat(64),
      label: 'x',
      purpose,
    }),
  ).filter((e) => e.property === 'purpose');

describe('the purpose of a token saved directly', () => {
  it.each([undefined, 'compute', 'inference', 'object_storage'])(
    'may be %s',
    (purpose) => expect(problems(purpose)).toEqual([]),
  );

  it('is not dns: that key is checked against the zones in use first', () => {
    expect(problems('dns')).toHaveLength(1);
  });
});
