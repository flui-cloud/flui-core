import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { OwnAddressService } from '../../management/services/own-address.service';
import { DnsKeyController } from './dns-key.controller';

jest.mock('@kubernetes/client-node', () => ({}));

const VULTR = 'vultr' as DnsProvider;

const shown = async (text?: string) => {
  const form = {
    provider: VULTR,
    name: 'Vultr DNS',
    fields: [],
    ...(text
      ? { guide: { steps: [{ title: 't', why: 'w', do: [{ text }] }] } }
      : {}),
  };
  const controller = new DnsKeyController(
    { form: () => form } as never,
    {} as never,
    new OwnAddressService({
      findOne: async () => ({ masterIpAddress: '203.0.113.9', nodes: [] }),
    } as never),
  );
  return controller.form(VULTR);
};

describe('the form of a key made for DNS', () => {
  it('writes the address of Flui where the guide asks to type it', async () => {
    const { guide } = await shown('Type **{address}**.');
    expect(guide?.steps[0].do[0].text).toBe('Type **203.0.113.9**.');
  });

  it('is shown as it is without a guide', async () => {
    expect((await shown()).guide).toBeUndefined();
  });
});
