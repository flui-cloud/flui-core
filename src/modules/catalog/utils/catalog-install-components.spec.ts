import { CatalogAppType } from '../enums/catalog-app-type.enum';
import type { CatalogManifest } from '../interfaces/catalog-manifest.interface';
import { trialInstallNeed } from './catalog-install-components';

const MI = 1024 * 1024;
const off = { horizontal: { enabled: false } };

const composed = {
  spec: {
    type: CatalogAppType.COMPOSED,
    options: [{ key: 'search', default: false }],
    components: [
      {
        name: 'db',
        resources: { requests: { cpu: '100m', memory: '256Mi' } },
        scaling: off,
        volumes: [
          { name: 'data', mountPath: '/var/lib/postgresql', size: '2Gi' },
        ],
      },
      {
        name: 'app',
        resources: { requests: { cpu: '50m', memory: '128Mi' } },
        scaling: { horizontal: { enabled: true, min: 2 } },
        volumes: [{ name: 'uploads', mountPath: '/uploads' }],
      },
      {
        name: 'search',
        when: { option: 'search' },
        resources: { requests: { memory: '512Mi' } },
        scaling: off,
        volumes: [{ name: 'index', mountPath: '/index', size: '5Gi' }],
      },
    ],
  },
} as unknown as CatalogManifest;

describe('what a catalog install asks of a trial space', () => {
  it('counts every component that will run, its copies, memory and volumes', () => {
    expect(trialInstallNeed('Stack', composed, {})).toEqual({
      name: 'Stack',
      copies: 3,
      memoryFloor: (256 + 2 * 128) * MI,
      volumes: [
        { name: 'data', size: '2Gi' },
        { name: 'uploads', size: '1Gi' },
      ],
    });
  });

  it('counts an option-gated component only when the option is on', () => {
    const need = trialInstallNeed('Stack', composed, { search: true });
    expect(need.copies).toBe(4);
    expect(need.volumes.map((v) => v.name)).toContain('index');
  });

  it('applies a non-composed app its own overrides, as the install does', () => {
    const standalone = {
      spec: {
        type: CatalogAppType.STANDALONE,
        resources: { requests: { memory: '512Mi' } },
        scaling: off,
        volumes: [{ name: 'home', mountPath: '/home', size: '10Gi' }],
      },
    } as unknown as CatalogManifest;
    expect(
      trialInstallNeed('code-server', standalone, {}, {
        memory: { request: '128Mi' },
        replicas: 2,
      } as never),
    ).toEqual({
      name: 'code-server',
      copies: 2,
      memoryFloor: 256 * MI,
      volumes: [{ name: 'home', size: '10Gi' }],
    });
  });
});
