import { utils } from 'ssh2';
import { SSHKeyGeneratorService } from './ssh-key-generator.service';

function publicKeyOf(bytes: number): string {
  const name = Buffer.from('ssh-ed25519');
  const length = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const blob = Buffer.concat([
    length(name.length),
    name,
    length(bytes),
    Buffer.alloc(bytes, 7),
  ]);
  return `ssh-ed25519 ${blob.toString('base64')}`;
}

describe('SSHKeyGeneratorService', () => {
  const service = new SSHKeyGeneratorService();

  afterEach(() => jest.restoreAllMocks());

  function answerWith(...publicKeys: string[]) {
    let call = 0;
    return jest.spyOn(utils, 'generateKeyPair').mockImplementation(((
      _type: unknown,
      _options: unknown,
      done: any,
    ) => {
      const key = publicKeys[Math.min(call++, publicKeys.length - 1)];
      done(null, { public: key, private: `private-${call}` });
    }) as never);
  }

  it('makes another key when the library returns one that is a byte short', async () => {
    const spy = answerWith(publicKeyOf(31), publicKeyOf(32));

    const pair = await service.generateKeyPair('ed25519');

    expect(pair.publicKey).toBe(publicKeyOf(32));
    expect(pair.privateKey).toBe('private-2');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('gives up with an error rather than handing out a malformed key', async () => {
    answerWith(publicKeyOf(31));
    await expect(service.generateKeyPair('ed25519')).rejects.toThrow(
      'every key was malformed',
    );
  });

  it('makes real keys that are always whole', async () => {
    for (let i = 0; i < 1500; i++) {
      const { publicKey } = await service.generateKeyPair('ed25519');
      expect(Buffer.from(publicKey.split(' ')[1], 'base64')).toHaveLength(51);
    }
  });
});
