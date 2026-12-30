import type { CopyAnswers } from '../core/copy-remap.core';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import {
  StackInstanceEntity,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import { STACK_ID, copyWorld, id, seal } from './stack-copy-world';

export const INSTANCE = id(900);
export const REQUESTER = id(901);
export const ANSWERS: CopyAnswers = {
  'umami-umami': { UMAMI_ADMIN_PASSWORD: { use: 'value', value: 'a new one' } },
  api: {
    STRIPE_KEY: { use: 'value', value: 'sk_test_of_the_copy' },
    PARTNER_URL: { use: 'source' },
    GATEWAY_KEY: { use: 'nothing' },
  },
};
const HOUR = 3_600_000;

/** An instance of the stack of `copyWorld`, asked for and not begun. */
export async function instanceRow(
  w: ReturnType<typeof copyWorld>,
  given: { versions?: StackInstanceVersion[]; answers?: CopyAnswers },
): Promise<StackInstanceEntity> {
  return {
    id: INSTANCE,
    code: 'c0d3x1',
    stackId: STACK_ID,
    projectId: w.instance().projectId,
    clusterId: 'c1',
    namespace: 'i-shop-c0d3x1',
    state: S.REQUESTED,
    generation: 1,
    originKey: 'c0d3x1',
    origin: { via: 'dashboard' },
    requestedBy: REQUESTER,
    versions: given.versions ?? [],
    dependencyChoices: [],
    reserved: { cpuMillicores: 100, memoryMi: 128 },
    ceiling: { cpuMillicores: 4000, memoryMi: 4096, storageMi: 20480 },
    snapshotSealed: w.service.seal(await w.service.photograph(STACK_ID)),
    answersSealed: seal(JSON.stringify(given.answers ?? ANSWERS)),
    dataCheckedAt: null,
    expiresAt: new Date(Date.now() + 72 * HOUR),
    lockToken: null,
    lockExpiresAt: null,
    cleaningSince: null,
    remains: [],
    removedAt: null,
    lastError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as StackInstanceEntity;
}
