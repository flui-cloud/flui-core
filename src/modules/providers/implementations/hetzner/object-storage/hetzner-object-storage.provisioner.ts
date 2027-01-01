import { Injectable } from '@nestjs/common';
import { GenericS3Backend } from '../../../../storage/implementations/generic-s3.backend';
import { KeyedStorageProvisioner } from '../../../object-storage-keys/keyed-storage.provisioner';
import { HetznerObjectStorageConnectionService } from './hetzner-object-storage-connection.service';

/** Hetzner has no API for storage credentials: a person makes them once. */
@Injectable()
export class HetznerObjectStorageProvisioner extends KeyedStorageProvisioner {
  constructor(
    keys: HetznerObjectStorageConnectionService,
    s3: GenericS3Backend,
  ) {
    super(keys, s3, true);
  }
}
