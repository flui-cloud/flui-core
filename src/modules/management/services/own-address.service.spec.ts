import { OwnAddressService } from './own-address.service';

const provider = (text: string) =>
  ({
    id: 'north',
    credentialFields: {
      type: 'api_key',
      fields: [],
      guide: { steps: [{ title: 'Let Flui in', why: 'w', do: [{ text }] }] },
    },
  }) as never;

const written = async (
  text: string,
  address: string | null,
  ...nodes: string[]
) => {
  const findOne = jest.fn(async () => ({
    masterIpAddress: address,
    nodes: nodes.map((ipAddress) => ({ ipAddress })),
  }));
  const service = new OwnAddressService({ findOne } as never);
  const { credentialFields } = await service.writtenIn(provider(text));
  return { text: credentialFields.guide!.steps[0].do[0].text, findOne };
};

describe('the address a provider has to let in', () => {
  it('is written in the guide', async () => {
    const { text } = await written('Type **{address}**.', '203.0.113.9');
    expect(text).toBe('Type **203.0.113.9**.');
  });

  it.each([null, '10.0.0.4'])('is described when it is %s', async (address) => {
    const { text } = await written('Type {address}.', address);
    expect(text).toBe('Type the public address of the server Flui runs on.');
  });

  it('is every one of its servers, each once', async () => {
    const { text } = await written(
      'Type {address}.',
      '203.0.113.9',
      '203.0.113.9',
      '10.0.0.4',
      '203.0.113.10',
    );
    expect(text).toBe('Type 203.0.113.9 and 203.0.113.10.');
  });

  it('is not looked for when the guide does not ask', async () => {
    const { text, findOne } = await written('Press Add.', '203.0.113.9');
    expect(text).toBe('Press Add.');
    expect(findOne).not.toHaveBeenCalled();
  });
});
