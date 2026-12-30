export const NO_WORKER_CODE = 'NO_WORKER_FOR_DEDICATED_APP';

const NO_WORKER = 'worker node, but this cluster has none';

export const noWorkerMessage = (slug: string): string =>
  `App "${slug}" uses dedicated (node-local) storage, which must run on a ` +
  `${NO_WORKER}. Add a server to the cluster, or ` +
  `redeploy with --allow-master to place it on the control-plane node.`;

/** An install keeps only the words of the refusal, so the refusal is read back from them. */
export const saysNoWorker = (message?: string | null): boolean =>
  !!message?.includes(NO_WORKER);
