import { HetznerCapabilitiesService } from './hetzner/hetzner-capabilities.service';
import { OvhCapabilitiesService } from './ovh/ovh-capabilities.service';
import { ScalewayCapabilitiesService } from './scaleway/scaleway-capabilities.service';

describe.each([
  HetznerCapabilitiesService,
  OvhCapabilitiesService,
  ScalewayCapabilitiesService,
])('the guide of %p', (Service) => {
  const infoOf = async () => {
    const service = Object.assign(Object.create(Service.prototype), {
      inner: { getProviderInfo: async () => ({}) },
    });
    return (await service.getProviderInfo()).credentialFields;
  };

  it('asks once for every value, and accepts its own examples', async () => {
    const { fields, guide } = await infoOf();
    const keys = fields.map(({ key }: { key: string }) => key);
    const asked = guide.steps.flatMap(
      (step: { fields?: string[] }) => step.fields ?? [],
    );
    expect(asked).toEqual(keys);
    for (const [key, check] of Object.entries<{
      pattern?: string;
      example?: string;
    }>(guide.checks)) {
      expect(keys).toContain(key);
      const pattern = new RegExp(check.pattern ?? '^$');
      if (check.example) expect(check.example).toMatch(pattern);
    }
  });
});
