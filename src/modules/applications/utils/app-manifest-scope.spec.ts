import { applyAppManifest } from './app-manifest-scope';
import {
  APP_DATA_PRIORITY_CLASS,
  APP_DATA_PRIORITY_MANIFEST,
} from './app-data-priority';

const statefulSet = (priority?: string) => `apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db
  namespace: shop
spec:
  template:
    spec:
${priority ? `      priorityClassName: ${priority}\n` : ''}      containers:
        - name: db
          image: postgres:17
`;

describe('applyAppManifest', () => {
  const applied = (yaml: string) => {
    const out: string[] = [];
    return applyAppManifest(
      {
        applyManifest: async (_k: string, m: string) => {
          out.push(m);
        },
      },
      'kubeconfig',
      yaml,
      'shop',
    ).then(() => out);
  };

  it('puts the priority of components with data on the cluster before a pod that names it', async () => {
    const yaml = statefulSet(APP_DATA_PRIORITY_CLASS);
    expect(await applied(yaml)).toEqual([APP_DATA_PRIORITY_MANIFEST, yaml]);
  });

  it('applies the manifest alone when no pod names it', async () => {
    const yaml = statefulSet();
    expect(await applied(yaml)).toEqual([yaml]);
  });

  it('still refuses what an application cannot create', async () => {
    await expect(
      applied(
        statefulSet(APP_DATA_PRIORITY_CLASS).replace(
          'namespace: shop',
          'namespace: kube-system',
        ),
      ),
    ).rejects.toThrow(/not in the application's namespace/);
  });
});
