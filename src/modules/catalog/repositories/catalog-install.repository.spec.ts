import { CatalogInstallRepository } from './catalog-install.repository';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';

/** A table of one row, matched the way the conditions of an update are. */
function table(row: Record<string, any>) {
  const matches = (where: Record<string, any>) =>
    Object.entries(where).every(([key, wanted]) => {
      if (wanted?.type === 'isNull') return row[key] == null;
      if (wanted?.type === 'not') return !wanted.value.includes(row[key]);
      return row[key] === wanted;
    });
  return new CatalogInstallRepository({
    update: async (where: Record<string, any>, patch: object) => {
      if (!matches(where)) return { affected: 0 };
      Object.assign(row, patch);
      return { affected: 1 };
    },
  } as never);
}

describe('an install that is being removed', () => {
  it.each([
    CatalogInstallStatus.UNINSTALLING,
    CatalogInstallStatus.UNINSTALLED,
  ])(
    'keeps reading %s whatever the installation goes on writing',
    async (status) => {
      const row = { id: 'i1', status, deletedAt: null };
      const installs = table(row);
      for (const late of [
        CatalogInstallStatus.RUNNING,
        CatalogInstallStatus.FAILED,
      ]) {
        expect(await installs.updateStatus('i1', late)).toBe(false);
      }
      expect(row.status).toBe(status);
    },
  );

  it('is written to as long as nobody asked for it to go', async () => {
    const row = {
      id: 'i1',
      status: CatalogInstallStatus.INSTALLING,
      deletedAt: null,
    };
    expect(
      await table(row).updateStatus('i1', CatalogInstallStatus.RUNNING),
    ).toBe(true);
    expect(row.status).toBe(CatalogInstallStatus.RUNNING);
  });
});
