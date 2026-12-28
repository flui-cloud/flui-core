import {
  dropPlatformKeys,
  keepPlatformLabels,
  keepPlatformMetadata,
} from './platform-keys.util';

const CATALOG_LABELS = {
  'flui.cloud/catalog-app': 'mariadb',
  'flui.cloud/catalog-install': 'install-1',
  'flui.cloud/db-engine': 'mariadb',
};
const CATALOG_METADATA = {
  catalogInstallId: 'install-1',
  catalogDefinitionId: 'definition-1',
  catalogVersion: '1.2.0',
  composedComponent: 'db',
  'flui.deploy.overrides': { name: 'shop' },
};

describe('labels and links the platform owns', () => {
  it('drops them from what a caller sends for a new application', () => {
    const dto = {
      labels: {
        team: 'shop',
        'example.com/tier': 'front',
        app: 'other',
        'flui-app-id': 'other-id',
        'app.kubernetes.io/instance': 'other',
        ...CATALOG_LABELS,
      },
      metadata: { note: 'mine', driftPolicy: 'ignore', ...CATALOG_METADATA },
    };
    dropPlatformKeys(dto);
    expect(dto).toEqual({
      labels: { team: 'shop', 'example.com/tier': 'front' },
      metadata: { note: 'mine', driftPolicy: 'ignore' },
    });
  });

  it('leaves a request without them alone', () => {
    const dto = { name: 'x' };
    dropPlatformKeys(dto as never);
    expect(dto).toEqual({ name: 'x' });
  });

  it('keeps the stored ones when a caller replaces the rest', () => {
    expect(
      keepPlatformLabels(
        { ...CATALOG_LABELS, team: 'shop' },
        { tier: 'front', 'flui.cloud/catalog-install': 'other' },
      ),
    ).toEqual({ ...CATALOG_LABELS, tier: 'front' });
    expect(
      keepPlatformMetadata(
        { ...CATALOG_METADATA, note: 'old' },
        { catalogInstallId: 'other' },
      ),
    ).toEqual(CATALOG_METADATA);
  });

  it('does not add a platform label the application never had', () => {
    expect(
      keepPlatformLabels(null, { 'flui-app-id': 'other-id', team: 'shop' }),
    ).toEqual({ team: 'shop' });
  });
});
