import type { DataSource } from 'typeorm';
import type { ApplicationAccessService } from '../../applications/services/application-access.service';
import type { AppEndpointReconciliationService } from '../../dns/services/app-endpoint-reconciliation.service';
import type { ClustersService } from '../../infrastructure/clusters/clusters.service';
import type { DefinitionsService } from '../data/definitions/definitions.service';
import type { RealDataCheckService } from '../data/real/real-data-check.service';
import type { CloneQueue } from '../executor/clone-queue.service';
import type { CopyRowsService } from '../executor/copy-rows.service';
import type { StackCloningRepository } from '../repositories/stack-cloning.repository';
import type { CloneAccessService } from '../services/clone-access.service';
import { ClonePlansService } from '../services/clone-plans.service';
import { CloneViewsService } from '../services/clone-views.service';
import type { CopyImagesService } from '../services/copy-images.service';
import { StackClonesService } from '../services/stack-clones.service';
import type { StackCopyService } from '../services/stack-copy.service';
import type { StackMembershipService } from '../services/stack-membership.service';
import type { StacksService } from '../services/stacks.service';

type CloneParts = [
  db: DataSource,
  stacks: StacksService,
  copies: StackCopyService,
  images: CopyImagesService,
  access: ApplicationAccessService,
  membership: StackMembershipService,
  rows: CopyRowsService,
  clones: StackCloningRepository,
  clusters: ClustersService,
  queue: CloneQueue,
  own: CloneAccessService,
  routes: AppEndpointReconciliationService,
  realData: RealDataCheckService,
  definitions: DefinitionsService,
];

export function wireClones(
  ...[
    db,
    stacks,
    copies,
    images,
    access,
    membership,
    rows,
    clones,
    clusters,
    queue,
    own,
    routes,
    realData,
    definitions,
  ]: CloneParts
): StackClonesService {
  return new StackClonesService(
    db,
    stacks,
    copies,
    access,
    membership,
    rows,
    clones,
    queue,
    realData,
    definitions,
    new ClonePlansService(
      db,
      stacks,
      copies,
      images,
      access,
      membership,
      clusters,
      own,
      routes,
    ),
    new CloneViewsService(db, access),
  );
}
