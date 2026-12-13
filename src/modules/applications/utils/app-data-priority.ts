import { ApplicationEntity } from '../entities/application.entity';

export const APP_DATA_PRIORITY_CLASS = 'flui-app-data';

/**
 * When a node runs short of memory the kubelet evicts first the pods furthest
 * over what they reserve, and among those the lower priority first. A
 * component that keeps its data on a volume of its node cannot come back
 * anywhere else, so it ranks above the processes that can. It never evicts
 * anything to make room: it waits for space like any other pod.
 */
export const APP_DATA_PRIORITY_MANIFEST = `apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: ${APP_DATA_PRIORITY_CLASS}
  labels:
    app.kubernetes.io/managed-by: flui-cloud
    flui.cloud/managed: "true"
value: 1000
preemptionPolicy: Never
globalDefault: false
description: "Application components that keep their data on a volume: evicted after the rest of the applications under node pressure."
`;

export function keepsData(app: Pick<ApplicationEntity, 'volumes'>): boolean {
  return (app.volumes?.length ?? 0) > 0;
}
