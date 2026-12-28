import { validateManifest } from './validate-manifest';

const app = (more: object = {}) => ({
  apiVersion: 'flui.cloud/v1beta1',
  kind: 'Application',
  metadata: { name: 'api' },
  deploy: { port: 3000 },
  ...more,
});

describe('a manifest with steps for temporary instances', () => {
  it('is good, and says that a deploy runs none of them', () => {
    const step = { name: 'migrate', run: 'npm run migrate', on: ['update'] };
    expect(validateManifest(app({ init: [step] }))).toMatchObject({
      valid: true,
      warnings: [{ path: '/init' }],
    });
    expect(validateManifest(app())).toMatchObject({
      valid: true,
      warnings: [],
    });
  });

  it('is refused when they are not a list, or anywhere but in an application', () => {
    expect(validateManifest(app({ init: 'migrate' }))).toMatchObject({
      valid: false,
      errors: [{ path: '/init' }],
    });
    expect(validateManifest({ kind: 'CatalogApp', init: [] }).valid).toBe(
      false,
    );
  });
});
