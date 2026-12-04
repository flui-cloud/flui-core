import { VersionController, publicApiUrlOf } from './version.controller';

describe('VersionController', () => {
  const previous = process.env.API_BASE_URL;
  afterEach(() => {
    if (previous === undefined) delete process.env.API_BASE_URL;
    else process.env.API_BASE_URL = previous;
  });

  it('names the public address the installation is configured on', () => {
    process.env.API_BASE_URL = 'https://api.example.com/';
    expect(new VersionController().getVersion().publicApiUrl).toBe(
      'https://api.example.com',
    );
  });

  it('names none when no usable address is configured', () => {
    delete process.env.API_BASE_URL;
    expect(new VersionController().getVersion()).not.toHaveProperty(
      'publicApiUrl',
    );
    expect(publicApiUrlOf('not a url')).toBeUndefined();
    expect(publicApiUrlOf('ftp://api.example.com')).toBeUndefined();
  });
});
