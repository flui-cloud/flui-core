import { NotFoundException } from '@nestjs/common';
import { CreateServerConfig } from '../interfaces/cloud-provider.interface';
import {
  CreateServerParams,
  Descriptor,
  Image,
  SSHKey,
  ServerKey,
} from './contract.generated';
import { carriedKey } from './carried-key';
import { ModuleCallError } from './module-error';
import { record, refOf, unpack } from './module-mappers';
import { ModuleGateway } from './provider-modules';

export async function serverParams(
  { descriptor }: ModuleGateway,
  config: CreateServerConfig,
  keys: () => Promise<SSHKey[]>,
): Promise<CreateServerParams> {
  if (!config.location || !config.server_type) {
    throw new ModuleCallError({
      code: 'invalid_request',
      message: 'A server needs a location and a size.',
    });
  }
  const managedFirewall = descriptor.firewall.backend !== 'host';
  return {
    name: config.name,
    machine: config.server_type,
    location: config.location,
    image: image(descriptor, config.image),
    sshKeys: await serverKeys(descriptor, keys, config.ssh_keys),
    bootstrap:
      config.user_data && descriptor.servers?.bootstrap?.method !== 'ssh'
        ? { script: config.user_data }
        : undefined,
    diskGb: config.diskSizeGb,
    networks: config.networks?.map((id) => ({ ref: unpack(id) })),
    firewalls: managedFirewall ? config.firewalls?.map(unpack) : undefined,
    volumes: config.attachedVolumes?.map((volume, i) => ({
      role: `volume-${i + 1}`,
      name: volume.name,
      sizeGb: Math.max(volume.sizeGb, descriptor.volumes?.minGb ?? 0),
      labels: record(volume.labels),
    })),
    labels: record(config.labels),
  };
}

async function serverKeys(
  descriptor: Descriptor,
  keys: () => Promise<SSHKey[]>,
  ids: string[] = [],
): Promise<ServerKey[]> {
  if (!ids.length) return [];
  const carried = ids.map(carriedKey);
  const known = carried.every(Boolean) ? [] : await keys();
  return ids.map((id, i) => {
    if (carried[i]) return carried[i];
    const key = known.find((one) => one.id === id);
    if (!key) {
      throw new NotFoundException(
        `SSH key ${id} is no longer at ${descriptor.name}.`,
      );
    }
    return {
      name: key.name,
      publicKey: key.publicKey ?? '',
      ref: refOf(key),
    };
  });
}

/** `ubuntu-24.04`, the name Flui uses everywhere, or the first the module offers. */
function image(descriptor: Descriptor, name?: string): Image {
  const [os, ...version] = name?.split('-') ?? [];
  if (os && version.length) return { os, version: version.join('-') };
  const first = descriptor.servers?.images[0];
  if (!first) {
    throw new ModuleCallError({
      code: 'invalid_request',
      message: 'Choose the operating system of the server.',
    });
  }
  return first;
}
