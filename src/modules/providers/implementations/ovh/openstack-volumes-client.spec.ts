import { FluiOpenStackClient } from './openstack-volumes-client';

describe('FluiOpenStackClient.rebootServer', () => {
  function build() {
    const client = new FluiOpenStackClient({} as never);
    jest
      .spyOn(client as any, 'endpoint')
      .mockResolvedValue('https://nova.example');
    return client;
  }

  it('succeeds when Nova answers 202 with an empty body (post() throws SyntaxError parsing it as JSON)', async () => {
    const client = build();
    jest
      .spyOn(client as any, 'post')
      .mockRejectedValue(new SyntaxError('Unexpected end of JSON input'));

    await expect(
      client.rebootServer('GRA11', 'srv-1'),
    ).resolves.toBeUndefined();
  });

  it('still propagates a real HTTP error from post() (not a SyntaxError)', async () => {
    const client = build();
    jest
      .spyOn(client as any, 'post')
      .mockRejectedValue(new Error('OpenStack POST … → HTTP 409 conflict'));

    await expect(client.rebootServer('GRA11', 'srv-1')).rejects.toThrow(
      'HTTP 409',
    );
  });

  it('calls the Nova action endpoint with a SOFT reboot body', async () => {
    const client = build();
    const post = jest.spyOn(client as any, 'post').mockResolvedValue(undefined);

    await client.rebootServer('GRA11', 'srv-1');

    expect(post).toHaveBeenCalledWith(
      'https://nova.example/servers/srv-1/action',
      {
        reboot: { type: 'SOFT' },
      },
    );
  });
});

describe('FluiOpenStackClient.serverStatusAnywhere', () => {
  const id = '6f404a1c-0000-4000-8000-000000000404';

  function build(byRegion: Record<string, string | Error>) {
    const client = new FluiOpenStackClient({} as never);
    jest.spyOn(client, 'regions').mockResolvedValue(Object.keys(byRegion));
    jest
      .spyOn(client as any, 'endpoint')
      .mockImplementation(async (_type, region) => `https://${region}`);
    jest.spyOn(client as any, 'get').mockImplementation(async (url: string) => {
      const answer = byRegion[new URL(url).host];
      if (answer instanceof Error) throw answer;
      return { server: { status: answer } };
    });
    return client;
  }
  const http = (code: number) =>
    new Error(`OpenStack GET https://x/servers/${id} → HTTP ${code} `);

  it('says the server is absent only when every region said so', async () => {
    await expect(
      build({ gra: http(404), de: http(404) }).serverStatusAnywhere(id),
    ).resolves.toBeNull();
  });

  it('does not take a region it could not read for an absence, even when the id contains 404', async () => {
    await expect(
      build({ gra: http(404), de: http(503) }).serverStatusAnywhere(id),
    ).rejects.toThrow('HTTP 503');
  });

  it('finds the server whatever the other regions answer', async () => {
    await expect(
      build({ gra: http(503), de: 'ACTIVE' }).serverStatusAnywhere(id),
    ).resolves.toBe('ACTIVE');
  });

  it('does not take an empty list of regions for an absence', async () => {
    await expect(build({}).serverStatusAnywhere(id)).rejects.toThrow('region');
  });
});
