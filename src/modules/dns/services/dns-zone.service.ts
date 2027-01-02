import { isBetaDns } from '../../providers/core/known-dns-providers';
import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import * as dnsPromises from 'node:dns/promises';
import { AppEndpointEntity } from '../entities/app-endpoint.entity';
import { ClusterDnsZoneEntity } from '../entities/cluster-dns-zone.entity';
import { DnsZoneEntity } from '../entities/dns-zone.entity';
import { CreateDnsZoneDto } from '../dto/create-dns-zone.dto';
import { DnsZoneResponseDto } from '../dto/dns-zone-response.dto';
import { DnsLookupResponseDto } from '../dto/dns-lookup-response.dto';
import { DnsProviderFactory } from '../../providers/services/dns-provider.factory';
import { makesWildcards } from '../../providers/services/acme-certificate.service';
import { DnsZoneInfo } from '../../providers/interfaces/dns-provider.interface';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { answerOfProvider } from '../utils/dns-provider-answer.util';
import { ClusterStatus } from '../../infrastructure/clusters/entities/cluster.entity';

@Injectable()
export class DnsZoneService {
  private readonly logger = new Logger(DnsZoneService.name);

  constructor(
    @InjectRepository(DnsZoneEntity)
    private readonly dnsZoneRepository: Repository<DnsZoneEntity>,
    private readonly dnsProviderFactory: DnsProviderFactory,
  ) {}

  async createZone(dto: CreateDnsZoneDto): Promise<DnsZoneEntity> {
    this.logger.log(
      `Creating DNS zone ${dto.zoneName} on provider ${dto.dnsProvider}`,
    );

    const dnsProvider = this.dnsProviderFactory.getDnsProviderOrFail(
      dto.dnsProvider,
    );

    let providerZoneId = dto.providerZoneId;
    let providerZoneName: string | null = null;

    if (!providerZoneId) {
      const found = await answerOfProvider(
        this.findProviderZone(dnsProvider, dto.zoneName),
      );
      if (!found) {
        throw new BadRequestException(
          `Zone ${dto.zoneName} not found in provider ${dto.dnsProvider}. ` +
            `Make sure the zone, or a zone that contains it, exists in your DNS provider account before registering it here.`,
        );
      }
      providerZoneId = found.zoneId;
      if (found.zoneName !== dto.zoneName) providerZoneName = found.zoneName;
    } else {
      const found = await answerOfProvider(dnsProvider.getZone(providerZoneId));
      if (!found) {
        throw new BadRequestException(
          `Zone ${providerZoneId} not found in provider ${dto.dnsProvider}.`,
        );
      }
      providerZoneId = found.zoneId;
    }

    const existing = await this.dnsZoneRepository.findOne({
      where: {
        providerZoneId,
        dnsProvider: dto.dnsProvider,
        zoneName: dto.zoneName,
      },
    });

    if (existing) {
      throw new ConflictException(
        `DNS zone ${dto.zoneName} (${providerZoneId}) is already registered for provider ${dto.dnsProvider}`,
      );
    }

    const zone = this.dnsZoneRepository.create({
      providerZoneId,
      zoneName: dto.zoneName,
      providerZoneName,
      dnsProvider: dto.dnsProvider,
      description: dto.description ?? null,
    });

    return await this.dnsZoneRepository.save(zone);
  }

  private async findProviderZone(
    dnsProvider: { getZoneByName(name: string): Promise<DnsZoneInfo | null> },
    zoneName: string,
  ): Promise<{ zoneId: string; zoneName: string } | null> {
    const labels = zoneName.replace(/\.$/, '').split('.');
    for (let i = 0; i < labels.length - 1; i++) {
      const candidate = labels.slice(i).join('.');
      const zone = await dnsProvider.getZoneByName(candidate);
      if (zone) return { zoneId: zone.zoneId, zoneName: candidate };
    }
    return null;
  }

  async listZones(): Promise<DnsZoneEntity[]> {
    return await this.dnsZoneRepository.find();
  }

  async getZone(id: string): Promise<DnsZoneEntity> {
    const zone = await this.dnsZoneRepository.findOne({ where: { id } });

    if (!zone) {
      throw new NotFoundException(`DNS zone with ID ${id} not found`);
    }

    return zone;
  }

  async deleteZone(id: string): Promise<void> {
    const zone = await this.dnsZoneRepository.findOne({
      where: { id },
      relations: ['clusterAssignments', 'clusterAssignments.cluster'],
    });

    if (!zone) {
      throw new NotFoundException(`DNS zone with ID ${id} not found`);
    }

    // A deleted cluster keeps its row, and with it its assignment to the zone.
    const assignments = zone.clusterAssignments ?? [];
    const inUse = assignments.filter(
      ({ cluster }) => cluster && cluster.status !== ClusterStatus.DELETED,
    );
    if (inUse.length > 0) {
      throw new ConflictException(
        `DNS zone ${zone.zoneName} is still assigned to ${inUse.length} cluster(s). ` +
          `Remove the cluster assignments before deleting the zone.`,
      );
    }

    await this.dnsZoneRepository.manager.transaction(async (manager) => {
      if (assignments.length > 0) {
        const left = In(assignments.map((assignment) => assignment.id));
        await manager.update(
          AppEndpointEntity,
          { clusterDnsZoneId: left },
          { clusterDnsZoneId: null },
        );
        await manager.delete(ClusterDnsZoneEntity, { id: left });
      }
      await manager.delete(DnsZoneEntity, { id });
    });
    this.logger.log(`Deleted DNS zone ${zone.zoneName} (${id})`);
  }

  getSupportedDnsProviders(): import('../../providers/enums/dns-provider.enum').DnsProvider[] {
    return this.dnsProviderFactory.getSupportedProviders();
  }

  async listProviderZones(provider: DnsProvider): Promise<DnsZoneInfo[]> {
    const dnsProvider = this.dnsProviderFactory.getDnsProvider(provider);
    if (!dnsProvider) {
      throw new BadRequestException(
        `Flui cannot use domains kept at ${provider}. It can at: ${this.getSupportedDnsProviders().join(', ')}.`,
      );
    }
    return await answerOfProvider(dnsProvider.listZones());
  }

  async verifyDnsResolution(
    hostname: string,
    expectedIp: string,
  ): Promise<DnsLookupResponseDto> {
    let resolvedAddresses: string[] = [];

    try {
      resolvedAddresses = await dnsPromises.resolve4(hostname);
    } catch {
      // NXDOMAIN, ENOTFOUND, etc. — hostname does not resolve
    }

    return {
      hostname,
      expectedIp,
      resolvedAddresses,
      matches: resolvedAddresses.includes(expectedIp),
    };
  }

  toResponseDto(zone: DnsZoneEntity): DnsZoneResponseDto {
    return {
      id: zone.id,
      providerZoneId: zone.providerZoneId,
      zoneName: zone.zoneName,
      dnsProvider: zone.dnsProvider,
      ...(isBetaDns(zone.dnsProvider) ? { dnsBeta: true } : {}),
      wildcardCertificates: makesWildcards(zone.dnsProvider),
      description: zone.description,
      recordTtlSeconds: zone.recordTtlSeconds,
      replicas: (zone.replicas ?? []).map((r) => ({
        id: r.id,
        dnsZoneId: r.dnsZoneId,
        dnsProvider: r.dnsProvider,
        providerZoneId: r.providerZoneId,
        status: r.status,
        lastReconciledAt: r.lastReconciledAt ?? null,
        errorMessage: r.errorMessage ?? null,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
      createdAt: zone.createdAt,
      updatedAt: zone.updatedAt,
    };
  }
}
