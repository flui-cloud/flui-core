import { OpenStackClient } from '@flui-cloud/infra';

/**
 * OVH's block storage is Cinder — the same OpenStack Keystone token already
 * used for Nova/Neutron authorizes it too, just against a third catalog
 * entry. Subclasses @flui-cloud/infra's OpenStackClient (rather than
 * reimplementing auth) to add the Cinder + Nova volume-attachment surface it
 * doesn't cover yet.
 */
const CINDER_SERVICE_TYPE = 'volumev3';

export interface CinderVolumeAttachment {
  id: string;
  server_id: string;
  device: string;
  attachment_id: string;
}

export interface CinderVolume {
  id: string;
  name: string;
  size: number;
  status: string;
  availability_zone?: string;
  metadata?: Record<string, string>;
  attachments: CinderVolumeAttachment[];
  created_at?: string;
}

export interface NovaVolumeAttachment {
  id: string;
  volumeId: string;
  serverId: string;
  device: string;
}

export class FluiOpenStackClient extends OpenStackClient {
  /**
   * @flui-cloud/infra's createVNet() resolves its region with no location
   * hint at all (unlike createServer, which takes one) — it always falls
   * back to this client's configured default region. Setting it just before
   * delegating is how callers steer which region a VNet lands in.
   */
  setDefaultRegion(region: string): void {
    this.config.defaultRegion = region;
  }

  /**
   * Nova's flavor list for one region. Public because the base client keeps
   * `get()` protected, and shape discovery has to read it per region: OVH's
   * newer regions carry flavors the public ordering catalog never lists.
   */
  async listFlavorsDetail(
    region: string,
  ): Promise<{ name: string; vcpus: number; ram: number; disk: number }[]> {
    const nova = await this.endpoint('compute', region);
    const body = await this.get<{
      flavors?: { name: string; vcpus: number; ram: number; disk: number }[];
    }>(`${nova.replace(/\/$/, '')}/flavors/detail`);
    return body.flavors ?? [];
  }

  /**
   * The server's status, or null once every region has said it is not there.
   * A region that could not be read is an error, never an absence: the base
   * client's own lookup takes both for "not found".
   */
  async serverStatusAnywhere(serverId: string): Promise<string | null> {
    const regions = await this.regions('compute');
    if (regions.length === 0) {
      throw new Error('OVH answered without any compute region.');
    }
    const answers = await Promise.allSettled(
      regions.map((region) => this.serverStatusIn(region, serverId)),
    );
    const found = answers.find(
      (answer) => answer.status === 'fulfilled' && answer.value !== null,
    ) as PromiseFulfilledResult<string> | undefined;
    if (found) return found.value;
    const unread = answers.find((answer) => answer.status === 'rejected');
    if (unread) throw unread.reason;
    return null;
  }

  private async serverStatusIn(
    region: string,
    serverId: string,
  ): Promise<string | null> {
    try {
      return await this.serverStatus(region, serverId);
    } catch (error) {
      if (error instanceof Error && / HTTP 404\b/.test(error.message)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * A subnet with a gateway makes DHCP hand the node a second default
   * route, which can pull pod egress onto this private-only VNet and into a
   * dead end. Neutron only drops the gateway on an explicit `null`, which
   * @flui-cloud/infra's createSubnet() never sends — so clear it right after
   * creation.
   */
  async clearSubnetGateway(region: string, subnetId: string): Promise<void> {
    const neutron = await this.endpoint('network', region);
    await this.put(`${neutron}/v2.0/subnets/${subnetId}`, {
      subnet: { gateway_ip: null },
    });
  }

  // ── Cinder (block storage) ──

  async listVolumes(region: string): Promise<CinderVolume[]> {
    const cinder = await this.endpoint(CINDER_SERVICE_TYPE, region);
    const body = await this.get<{ volumes: CinderVolume[] }>(
      `${cinder}/volumes/detail`,
    );
    return body.volumes ?? [];
  }

  async getVolume(
    region: string,
    volumeId: string,
  ): Promise<CinderVolume | null> {
    const cinder = await this.endpoint(CINDER_SERVICE_TYPE, region);
    try {
      const body = await this.get<{ volume: CinderVolume }>(
        `${cinder}/volumes/${volumeId}`,
      );
      return body.volume ?? null;
    } catch (e) {
      if (e instanceof Error && e.message.includes('404')) return null;
      throw e;
    }
  }

  async createVolume(
    region: string,
    spec: {
      name: string;
      sizeGb: number;
      metadata?: Record<string, string>;
      availabilityZone?: string;
    },
  ): Promise<CinderVolume> {
    const cinder = await this.endpoint(CINDER_SERVICE_TYPE, region);
    const body = await this.post<{ volume: CinderVolume }>(
      `${cinder}/volumes`,
      {
        volume: {
          name: spec.name,
          size: spec.sizeGb,
          ...(spec.metadata ? { metadata: spec.metadata } : {}),
          ...(spec.availabilityZone
            ? { availability_zone: spec.availabilityZone }
            : {}),
        },
      },
    );
    return body.volume;
  }

  async deleteVolume(region: string, volumeId: string): Promise<void> {
    const cinder = await this.endpoint(CINDER_SERVICE_TYPE, region);
    await this.del(`${cinder}/volumes/${volumeId}`);
  }

  async extendVolume(
    region: string,
    volumeId: string,
    newSizeGb: number,
  ): Promise<void> {
    const cinder = await this.endpoint(CINDER_SERVICE_TYPE, region);
    await this.post(`${cinder}/volumes/${volumeId}/action`, {
      'os-extend': { new_size: newSizeGb },
    });
  }

  /** Cinder creates asynchronously; a volume must reach 'available' before it can be attached. */
  async waitForVolumeAvailable(
    region: string,
    volumeId: string,
    timeoutMs = 60_000,
    pollIntervalMs = 2_000,
  ): Promise<CinderVolume> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const volume = await this.getVolume(region, volumeId);
      if (volume?.status === 'available') return volume;
      if (volume?.status === 'error') {
        throw new Error(`OVH volume ${volumeId} entered status 'error'`);
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    throw new Error(
      `OVH volume ${volumeId} did not become available within ${timeoutMs}ms`,
    );
  }

  /**
   * The instance's virtual serial console — reachable through Nova's own API,
   * not the network, so it still answers when SSH/ICMP to the guest do not.
   * The one diagnostic that can tell "the network is down" apart from
   * "the guest never got this far".
   */
  async getConsoleOutput(
    region: string,
    serverId: string,
    length = 200,
  ): Promise<string> {
    const nova = await this.endpoint('compute', region);
    const body = await this.post<{ output: string }>(
      `${nova}/servers/${serverId}/action`,
      { 'os-getConsoleOutput': { length } },
    );
    return body.output ?? '';
  }

  /**
   * A SOFT reboot (ACPI restart, guest-OS-level) rather than power-cycling
   * the hypervisor domain — the NIC hot-attached moments earlier is already
   * live on the virtual PCI bus, so a normal kernel boot enumerates it from
   * the start same as any other device, instead of racing cloud-init's very
   * first metadata query against the guest's own hot-plug handling.
   */
  async rebootServer(region: string, serverId: string): Promise<void> {
    const nova = await this.endpoint('compute', region);
    try {
      await this.post(`${nova}/servers/${serverId}/action`, {
        reboot: { type: 'SOFT' },
      });
    } catch (error) {
      // Nova answers os-reboot with 202 and an empty body; the shared
      // post()/parse() helper only special-cases 204, so it tries
      // `res.json()` on that empty 202 body and throws a SyntaxError. An
      // actual HTTP error from parse() is a plain Error with the status in
      // its message, not a SyntaxError, so this can't mask a real failure.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }

  // ── Rescue: the way back into a node whose network is closed ──

  /**
   * Boots the server from `imageRef`, keeping its own disk attached but not
   * mounted. The image must be another distribution: rescued with its own image
   * the guest mounts its original root by label and boots the locked system.
   */
  async rescueServer(
    region: string,
    serverId: string,
    imageRef: string,
  ): Promise<void> {
    const nova = await this.endpoint('compute', region);
    await this.post(`${nova}/servers/${serverId}/action`, {
      rescue: { rescue_image_ref: imageRef },
    });
  }

  async unrescueServer(region: string, serverId: string): Promise<void> {
    const nova = await this.endpoint('compute', region);
    try {
      await this.post(`${nova}/servers/${serverId}/action`, { unrescue: null });
    } catch (error) {
      // 202 with an empty body, the same parser trap as os-reboot.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }

  /** A browser console on the server (noVNC), valid for a short while. */
  async consoleUrl(region: string, serverId: string): Promise<string | null> {
    const nova = await this.endpoint('compute', region);
    const body = await this.post<{ console?: { url?: string } }>(
      `${nova}/servers/${serverId}/action`,
      { 'os-getVNCConsole': { type: 'novnc' } },
    );
    return body?.console?.url ?? null;
  }

  async serverStatus(region: string, serverId: string): Promise<string | null> {
    const nova = await this.endpoint('compute', region);
    const body = await this.get<{ server?: { status?: string } }>(
      `${nova}/servers/${serverId}`,
    );
    return body.server?.status ?? null;
  }

  /** Public images of the region whose name matches, newest first. */
  async findImages(
    region: string,
    name: RegExp,
  ): Promise<{ id: string; name: string }[]> {
    const glance = await this.endpoint('image', region);
    const body = await this.get<{
      images?: {
        id: string;
        name?: string;
        created_at?: string;
        visibility?: string;
      }[];
    }>(`${glance}/v2/images?visibility=public&status=active&limit=500`);
    return (body.images ?? [])
      .filter((image) => image.name && name.test(image.name))
      .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
      .map((image) => ({ id: image.id, name: image.name as string }));
  }

  // ── Nova volume attachments (join/leave a volume to a server) ──

  async listServerVolumeAttachments(
    region: string,
    serverId: string,
  ): Promise<NovaVolumeAttachment[]> {
    const nova = await this.endpoint('compute', region);
    const body = await this.get<{
      volumeAttachments: {
        id: string;
        volumeId: string;
        serverId: string;
        device: string;
      }[];
    }>(`${nova}/servers/${serverId}/os-volume_attachments`);
    return (body.volumeAttachments ?? []).map((a) => ({
      id: a.id,
      volumeId: a.volumeId,
      serverId: a.serverId,
      device: a.device,
    }));
  }

  async attachVolumeToServer(
    region: string,
    serverId: string,
    volumeId: string,
  ): Promise<NovaVolumeAttachment> {
    const nova = await this.endpoint('compute', region);
    const body = await this.post<{
      volumeAttachment: {
        id: string;
        volumeId: string;
        serverId: string;
        device: string;
      };
    }>(`${nova}/servers/${serverId}/os-volume_attachments`, {
      volumeAttachment: { volumeId },
    });
    const a = body.volumeAttachment;
    return {
      id: a.id,
      volumeId: a.volumeId,
      serverId: a.serverId,
      device: a.device,
    };
  }

  async detachVolumeFromServer(
    region: string,
    serverId: string,
    attachmentId: string,
  ): Promise<void> {
    const nova = await this.endpoint('compute', region);
    await this.del(
      `${nova}/servers/${serverId}/os-volume_attachments/${attachmentId}`,
    );
  }
}
