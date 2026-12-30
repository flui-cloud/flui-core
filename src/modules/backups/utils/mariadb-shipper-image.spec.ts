import {
  MARIADB_SHIPPER_11_IMAGE,
  MARIADB_SHIPPER_12_IMAGE,
} from '../../../config/platform-images.config';
import {
  mariadbShipperImage,
  shipperPullPolicy,
} from './mariadb-shipper-image';

describe('the companion that backs a MariaDB up continuously', () => {
  const previous = process.env.MARIADB_SHIPPER_IMAGE;
  beforeEach(() => delete process.env.MARIADB_SHIPPER_IMAGE);
  afterAll(() => {
    if (previous === undefined) delete process.env.MARIADB_SHIPPER_IMAGE;
    else process.env.MARIADB_SHIPPER_IMAGE = previous;
  });

  it.each([
    ['library/mariadb:11@sha256:aa', MARIADB_SHIPPER_11_IMAGE],
    ['docker.io/library/mariadb:11.8-noble', MARIADB_SHIPPER_11_IMAGE],
    ['mariadb:10.11', MARIADB_SHIPPER_11_IMAGE],
    ['mariadb:12.3-noble@sha256:aa', MARIADB_SHIPPER_12_IMAGE],
    ['registry.example.test:5000/mariadb', MARIADB_SHIPPER_12_IMAGE],
    [undefined, MARIADB_SHIPPER_12_IMAGE],
  ])('for %s is as old as its server, or newer', (server, image) => {
    expect(mariadbShipperImage(server)).toBe(image);
  });

  it('goes by the version of the server where the image is named by its content alone', () => {
    const eleven = `library/mariadb@sha256:73c3${'0'.repeat(60)}`;
    const twelve = `library/mariadb@sha256:7a6c${'0'.repeat(60)}`;
    expect(mariadbShipperImage(eleven, '11.8.10-MariaDB-ubu2404')).toBe(
      MARIADB_SHIPPER_11_IMAGE,
    );
    expect(mariadbShipperImage(twelve, '12.3.4-MariaDB-ubu2404')).toBe(
      MARIADB_SHIPPER_12_IMAGE,
    );
    expect(mariadbShipperImage(twelve)).toBe(MARIADB_SHIPPER_12_IMAGE);
  });

  it('is the one the installation names, when it names one', () => {
    process.env.MARIADB_SHIPPER_IMAGE = ' mirror.example.test/shipper:12.3 ';
    expect(mariadbShipperImage('mariadb:11')).toBe(
      'mirror.example.test/shipper:12.3',
    );
  });

  it('keeps a database starting when the registry does not answer', () => {
    expect(shipperPullPolicy(MARIADB_SHIPPER_12_IMAGE)).toBe('IfNotPresent');
    expect(shipperPullPolicy('mirror.example.test/shipper:12.3')).toBe(
      'Always',
    );
  });
});
