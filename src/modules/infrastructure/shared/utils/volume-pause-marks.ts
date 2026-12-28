/**
 * Selectable, so a sweep can find every paused workload in a cluster with one
 * request. Kubernetes cannot select on annotations, which is why the marker is
 * a label and the details beside it are annotations.
 */
export const PAUSED_LABEL = 'flui.cloud/paused-for-copy';
export const PAUSED_REPLICAS_ANNOTATION = 'flui.cloud/paused-replicas';
export const PAUSED_AT_ANNOTATION = 'flui.cloud/paused-at';
/** The copy of the API whose volume copy took the pause. */
export const PAUSED_BY_ANNOTATION = 'flui.cloud/paused-by';
/** When the pause is over whatever became of the copy. Without it, it lasts as long as a copy may. */
export const PAUSED_UNTIL_ANNOTATION = 'flui.cloud/paused-until';

/** What a patch says of a workload that is not paused, or not any more. */
export const NOT_PAUSED = {
  labels: { [PAUSED_LABEL]: null },
  annotations: {
    [PAUSED_REPLICAS_ANNOTATION]: null,
    [PAUSED_AT_ANNOTATION]: null,
    [PAUSED_BY_ANNOTATION]: null,
    [PAUSED_UNTIL_ANNOTATION]: null,
  },
} as const;
