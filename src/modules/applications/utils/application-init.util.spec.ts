import {
  serializeApplicationManifest,
  validateApplicationManifest,
} from './application-manifest.util';
import { initNotice } from './application-init.util';

const APP = `apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: api
deploy:
  port: 3000
`;
const withInit = (init: string) => `${APP}init:\n${init}`;
const refusal = (init: string): string => {
  try {
    validateApplicationManifest(withInit(init));
  } catch (error) {
    return error.message;
  }
  return 'accepted';
};

describe('init in flui.yaml', () => {
  it('is kept on the manifest, with a notice that nothing of it is run here', () => {
    const { manifest, warnings } = validateApplicationManifest(
      withInit(`  - name: migrate
    run: npm run migrate
    on: [empty, update]
`),
    );
    expect(manifest.init).toEqual([
      { name: 'migrate', run: 'npm run migrate', on: ['empty', 'update'] },
    ]);
    expect(warnings).toMatchObject([{ path: '/init' }]);
    expect(serializeApplicationManifest(manifest)).toContain('npm run migrate');
    expect(initNotice(manifest)).toHaveLength(1);
    const plain = validateApplicationManifest(APP);
    expect(plain.warnings).toEqual([]);
    expect(initNotice(plain.manifest)).toEqual([]);
  });

  it.each([
    [
      'two actions',
      '  - {name: a, run: x, sql: {service: db, file: a.sql}, on: [empty]}',
    ],
    ['no action', '  - {name: a, on: [empty]}'],
    [
      'sample data on an update',
      '  - {name: a, load: {service: db, file: a.sql}, on: [update]}',
    ],
    [
      'a file outside of the repository',
      '  - {name: a, sql: {service: db, file: ../a.sql}, on: [empty]}',
    ],
    [
      'repeatable without a check',
      '  - {name: a, run: x, on: [update], repeatable: true}',
    ],
    [
      'a check of a command without its database',
      '  - {name: a, run: x, on: [update], verify: {sql: select 1, expect: "1"}}',
    ],
    [
      'the same name twice',
      '  - {name: a, run: x, on: [update]}\n  - {name: a, run: y, on: [update]}',
    ],
    [
      'an anonymization nobody checks',
      '  - {name: a, sql: {service: db, file: a.sql}, on: [restored], anonymizes: true}',
    ],
    [
      'an anonymization that runs on other data too',
      '  - {name: a, sql: {service: db, file: a.sql}, on: [restored, update], anonymizes: true, verify: {sql: select 1, expect: "1"}}',
    ],
    [
      'an anonymization that may fail',
      '  - {name: a, sql: {service: db, file: a.sql}, on: [restored], anonymizes: true, required: false, verify: {sql: select 1, expect: "1"}}',
    ],
    ['an unknown occasion', '  - {name: a, run: x, on: [always]}'],
  ])('refuses %s', (_what, init) => {
    expect(refusal(`${init}\n`)).toContain('/init');
  });
});
