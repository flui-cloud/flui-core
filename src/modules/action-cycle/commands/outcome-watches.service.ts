import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { DataSource } from 'typeorm';
import type { Observation } from './command-observer.service';
import {
  COMPONENT_PROBE,
  ISSUER_PROBE,
  OutcomeProbe,
  OutcomeQuestion,
  REGISTRY_PROBE,
} from './outcome-probe';
import { watchRoute, watchSanCertificate } from './watches/dns.watch';
import {
  watchOperations,
  watchStorageGrowth,
} from './watches/operations.watch';
import { watchRelease } from './watches/release.watch';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Every watch a route can name, with how long its work may reasonably take. */
export const OUTCOME_WATCHES = {
  /** One or more applications, from their build to the moment they run. */
  release: { within: DAY },
  /** Every operation the command started. */
  operations: { within: DAY },
  'storage-growth': { within: DAY },
  route: { within: 30 * MINUTE },
  'san-certificate': { within: 15 * MINUTE },
  issuer: { within: 10 * MINUTE },
  component: { within: 15 * MINUTE },
  registry: { within: 30 * MINUTE },
} as const satisfies Record<string, { within: number }>;

export type OutcomeWatchName = keyof typeof OUTCOME_WATCHES;

/**
 * Work that goes on after a route has answered and has no operation of its
 * own, read where the domain that does it writes it down.
 */
@Injectable()
export class OutcomeWatchesService {
  constructor(
    private readonly db: DataSource,
    private readonly modules: ModuleRef,
  ) {}

  look(
    name: OutcomeWatchName,
    question: OutcomeQuestion,
  ): Promise<Observation> {
    switch (name) {
      case 'release':
        return watchRelease(this.db, question);
      case 'operations':
        return watchOperations(this.db, question);
      case 'storage-growth':
        return watchStorageGrowth(this.db, question);
      case 'route':
        return watchRoute(this.db, question);
      case 'san-certificate':
        return watchSanCertificate(this.db, question);
      case 'issuer':
        return this.probe(ISSUER_PROBE, question);
      case 'component':
        return this.probe(COMPONENT_PROBE, question);
      case 'registry':
        return this.probe(REGISTRY_PROBE, question);
    }
  }

  private async probe(
    token: symbol,
    question: OutcomeQuestion,
  ): Promise<Observation> {
    return this.modules
      .get<OutcomeProbe>(token, { strict: false })
      .look(question);
  }
}
