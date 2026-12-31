import { EncryptionService } from './encryption.service';

describe('the token a server joins a cluster with', () => {
  const service = Object.create(
    EncryptionService.prototype,
  ) as EncryptionService;

  it('never holds a character that K3s or YAML would read as something else', () => {
    const tokens = Array.from({ length: 500 }, () =>
      service.generateK3sToken(),
    );
    expect(tokens.filter((t) => !/^[a-zA-Z0-9]{128}$/.test(t))).toEqual([]);
    expect(new Set(tokens).size).toBe(500);
  });
});
