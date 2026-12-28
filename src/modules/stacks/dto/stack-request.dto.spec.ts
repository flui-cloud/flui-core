import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Sensitivity } from '../../mask/constants/sensitivity';
import { fakeValueFor } from '../../mask/utils/fake-value.util';
import { StackSharedDependencyRequestDto } from './stack-request.dto';

const problemsOf = async (address: string) =>
  (
    await validate(
      plainToInstance(StackSharedDependencyRequestDto, {
        name: 'mail',
        address,
      }),
    )
  ).map((e) => e.property);

describe('the address of a shared dependency', () => {
  it('is refused when it is the stand-in shown in its place', async () => {
    for (const real of ['smtp.example.com', '10.0.0.7', '2a01:4f8::7']) {
      const shown = fakeValueFor(
        Sensitivity.NETWORK_IDENTIFIER,
        real,
        {} as never,
        'salt',
      );
      expect(await problemsOf(shown)).toEqual(['address']);
      expect(await problemsOf(`https://${shown}/v1`)).toEqual(['address']);
    }
  });

  it('is taken otherwise', async () => {
    for (const real of ['smtp.example.com', 'https://a.mask.invalid-x.io/v1']) {
      expect(await problemsOf(real)).toEqual([]);
    }
  });
});
