import { Global, Logger, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ModuleCapabilities } from '../../module-host/module-capabilities';
import { ModuleCloudProvider } from '../../module-host/module-cloud-provider';
import { ModuleCallError } from '../../module-host/module-error';
import {
  ModuleGateway,
  PROVIDER_MODULES,
} from '../../module-host/provider-modules';
import { OvhCapabilitiesService } from './ovh-capabilities.service';
import { OvhProviderModule } from './ovh-provider.module';
import { OvhProviderService } from './ovh-provider.service';

const gateway = {
  descriptor: { id: 'ovh', name: 'OVHcloud' },
  has: () => true,
} as unknown as ModuleGateway;

async function chosenWith(open?: () => Promise<ModuleGateway | undefined>) {
  const modules = open
    ? [{ provide: PROVIDER_MODULES, useValue: { open } }]
    : [];
  @Global()
  @Module({
    providers: [{ provide: 'ICredentialProvider', useValue: {} }, ...modules],
    exports: ['ICredentialProvider', ...modules.map((m) => m.provide)],
  })
  class Around {}
  const app = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      Around,
      OvhProviderModule,
    ],
  }).compile();
  return [app.get(OvhProviderService), app.get(OvhCapabilitiesService)].map(
    (service) => service.constructor,
  );
}

describe('which code serves OVHcloud', () => {
  const builtIn = [OvhProviderService, OvhCapabilitiesService];

  afterEach(() => jest.restoreAllMocks());

  it('is the built-in one unless this installation asks for the module', async () => {
    expect(await chosenWith()).toEqual(builtIn);
    expect(await chosenWith(async () => undefined)).toEqual(builtIn);
  });

  it('is the module when it is there', async () => {
    expect(await chosenWith(async () => gateway)).toEqual([
      ModuleCloudProvider,
      ModuleCapabilities,
    ]);
  });

  it('says so when the module was asked for and cannot be used', async () => {
    const said = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const unusable = async () => {
      throw ModuleCallError.unusable('ovh');
    };
    expect(await chosenWith(unusable)).toEqual(builtIn);
    expect(said).toHaveBeenCalledTimes(1);
  });
});
