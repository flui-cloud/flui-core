import { BadRequestException } from '@nestjs/common';
import { VolumeBackupDestinationService } from './volume-backup-destination.service';
import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { ProvisionerReadiness } from '../../storage/interfaces/object-storage-provisioner.interface';

const SCW = StorageBackendProvider.SCALEWAY_OBJECT_STORAGE;
const OVH = StorageBackendProvider.OVH_OBJECT_STORAGE;
const HZ = StorageBackendProvider.HETZNER_OBJECT_STORAGE;
const READY: ProvisionerReadiness = { ready: true };
const NO: ProvisionerReadiness = { ready: false, message: 'Not connected.' };

function build(readiness: Record<string, ProvisionerReadiness>) {
  const provisioned: StorageBackendProvider[] = [];
  const factory = {
    forProvider: (p: StorageBackendProvider) =>
      readiness[p]
        ? {
            isReady: async () => readiness[p],
            provisionDestination: async () => {
              provisioned.push(p);
              return { bucket: 'b', accessKey: 'a', secretKey: 's' };
            },
          }
        : null,
  };
  const service = new VolumeBackupDestinationService(
    {} as never,
    {} as never,
    factory as never,
  );
  const resolve = (cloud: string, userId: string | null = 'u1') =>
    service.resolve(
      undefined,
      undefined,
      cloud as CloudProvider,
      'c1',
      userId ?? undefined,
    );
  return { resolve, provisioned };
}

describe('where a volume backup goes when nothing was chosen', () => {
  it.each([
    [CloudProvider.OVH, OVH],
    [CloudProvider.SCALEWAY, SCW],
    [CloudProvider.HETZNER, HZ],
  ])('uses the own storage of %s', async (cloud, storage) => {
    const { resolve, provisioned } = build({
      [SCW]: READY,
      [OVH]: READY,
      [HZ]: READY,
    });
    await resolve(cloud);
    expect(provisioned).toEqual([storage]);
  });

  it('does not leave the own provider when its storage is not ready', async () => {
    const { resolve, provisioned } = build({ [SCW]: READY, [HZ]: NO });
    await expect(resolve('hetzner')).rejects.toThrow('Not connected.');
    expect(provisioned).toEqual([]);
  });

  it('creates nothing on another provider for one without its own storage', async () => {
    const { resolve, provisioned } = build({ [SCW]: READY, [OVH]: READY });
    const failure = resolve('byos');
    await expect(failure).rejects.toThrow(BadRequestException);
    await expect(failure).rejects.toThrow('Choose a backup destination');
    expect(provisioned).toEqual([]);
  });

  it('says so when the own storage cannot be created here', async () => {
    const { resolve } = build({ [SCW]: READY });
    await expect(resolve('hetzner')).rejects.toThrow(
      'cannot create backup storage on Hetzner Cloud',
    );
  });

  it('needs to know who asks before creating storage', async () => {
    const { resolve, provisioned } = build({ [HZ]: READY });
    await expect(resolve('hetzner', null)).rejects.toThrow(
      'userId is required',
    );
    expect(provisioned).toEqual([]);
  });
});
