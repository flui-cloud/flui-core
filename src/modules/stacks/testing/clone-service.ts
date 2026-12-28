import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { CloneAccessService } from '../services/clone-access.service';
import { CopyImagesService } from '../services/copy-images.service';
import type { DefinitionsService } from '../data/definitions/definitions.service';
import type { RealDataCheckService } from '../data/real/real-data-check.service';
import type { CloneQueue } from '../executor/clone-queue.service';
import type { CopyRowsService } from '../executor/copy-rows.service';
import type { StackCloningRepository } from '../repositories/stack-cloning.repository';
import type { StackMembershipService } from '../services/stack-membership.service';
import { stackNotFound } from '../stack-errors';
import type { copyWorld } from './stack-copy-world';
import { codes } from './copy-note-words';
import { wireClones } from './wire-clones';
import { type CopyNote } from '../core/copy-notes.core';

/** The service people ask for copies, with what each of them may do and who can read what. */
export function cloneService(parts: {
  world: Pick<ReturnType<typeof copyWorld>, 'tables' | 'reader' | 'service'>;
  db: object;
  connections: Array<{ id: string; userId: string }>;
  membership: StackMembershipService;
  rows: CopyRowsService;
  clones: StackCloningRepository;
  queue: CloneQueue;
  realData: RealDataCheckService;
  definitions: DefinitionsService;
}) {
  const { world: w, db, connections, membership, rows, clones, queue } = parts;
  const { realData, definitions } = parts;
  const { tables } = w;
  /** Who can neither read the repository nor download a private image today. */
  const shutOut = new Set<string>();
  const registry = { asked: [] as Array<string | null>, isPrivate: false };
  const signIn = {
    address: 'https://flui.example/authz' as string | undefined,
  };
  /** What the caller may not do: a permission, or one and where. */
  const refuses = new Set<string>();
  const forbid = (what: string) => {
    if (refuses.has(what)) throw new Error(`Not allowed to ${what}`);
  };
  const access = {
    assertCanInProject: async (
      _u: unknown,
      permission: string,
      target: { projectId: string },
    ) => forbid(`${permission} in ${target.projectId}`),
    assertCanCreate: async () => forbid('create'),
    assertCan: async (_u: unknown, permission: string) => forbid(permission),
    can: async (_u: unknown, permission: string) => !refuses.has(permission),
  };
  const stacks = {
    get: async (_u: unknown, inProject: string, stackId: string) => {
      const row = tables.stacks.find(
        (s) => s.id === stackId && !s.deletedAt && s.projectId === inProject,
      );
      if (!row) throw stackNotFound();
      return {
        id: row.id,
        name: row.name,
        clusterId: row.clusterId,
        projectId: row.projectId,
        saved: true,
        partial: false,
        components: tables.apps
          .filter((a) => a.stackId === row.id && !a.deletedAt)
          .map((a) => ({ name: a.componentName, applications: [a] })),
      };
    },
  };
  const elsewhere = { refused: [] as object[], noted: [] as CopyNote[] };
  const imagesThere = new CopyImagesService(
    {
      asPulledBy: async ({ userId }: ApplicationEntity) => {
        registry.asked.push(userId ?? null);
        return registry.isPrivate && (!userId || shutOut.has(userId))
          ? { state: 'denied' }
          : { state: 'found', architectures: [] };
      },
      onFluiRegistry: async () => ({ state: 'found', architectures: [] }),
    } as never,
    {
      liveNodeFacts: async () =>
        new Map([['server-1', { takesNewApps: true, architecture: 'x86' }]]),
    } as never,
    w.reader,
  );
  const room: Record<string, any> = {
    canDeploy: true,
    reason: 'available',
    available: { cpu: '1', memory: '1Gi' },
  };
  const service = wireClones(
    db as never,
    stacks as never,
    w.service,
    {
      check: async (...asked: Parameters<CopyImagesService['check']>) => {
        const { refused, noted } = await imagesThere.check(...asked);
        return {
          refused: [...elsewhere.refused, ...refused],
          noted: [...elsewhere.noted, ...noted],
        };
      },
    } as never,
    access as never,
    membership,
    rows,
    clones,
    {
      checkResourceAvailability: async () => {
        if (room.silent) throw new Error('ETIMEDOUT');
        return room;
      },
    } as never,
    queue,
    new CloneAccessService(
      w.reader,
      {
        findById: async (key: string) => connections.find((c) => c.id === key),
        findByUserId: async (userId: string) =>
          connections.filter((c) => c.userId === userId),
      } as never,
      {
        getOctokit: async (userId: string) => ({
          repos: {
            get: async () => {
              if (shutOut.has(userId)) {
                throw Object.assign(new Error('Not Found'), { status: 404 });
              }
            },
          },
        }),
      } as never,
    ),
    { resolveGatewayForwardAuthAddress: async () => signIn.address } as never,
    realData,
    definitions,
  );
  codes(service, 'plan', 'planWithData', 'planDataAgain');
  return { service, refuses, elsewhere, room, shutOut, registry, signIn };
}
