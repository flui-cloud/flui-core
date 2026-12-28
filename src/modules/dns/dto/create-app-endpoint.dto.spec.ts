import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateAppEndpointDto } from './create-app-endpoint.dto';

describe('the path an endpoint answers for', () => {
  const refused = async (routePath?: string) =>
    (await validate(plainToInstance(CreateAppEndpointDto, { routePath })))
      .map((e) => e.property)
      .includes('routePath');

  it.each([undefined, '', '/', '/api', 'api', '/api/v1.0/a_b~c%20d'])(
    'may be %s',
    async (path) => expect(await refused(path)).toBe(false),
  );

  it.each([
    '/x`) || Host(`other.example.org',
    "/x'); system('id'); //",
    '/a b',
  ])(
    'may not be %s, which is read as something else further on',
    async (path) => expect(await refused(path)).toBe(true),
  );
});
