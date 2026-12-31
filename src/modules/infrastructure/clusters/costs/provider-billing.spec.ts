import { addModuleProvider } from '../../../providers/core/known-providers';
import {
  billingOf,
  costWhileStopped,
  currencyOf,
  money,
} from './provider-billing';

describe('what a stopped server costs', () => {
  it.each(['hetzner', 'ovh'])('promises no saving on %s', (provider) => {
    expect(costWhileStopped(provider)).toContain('saves nothing');
  });

  it('says what Scaleway still charges for', () => {
    expect(costWhileStopped('scaleway')).toContain(
      'still charges for their volumes and public addresses',
    );
  });

  it('believes the module of a provider this code does not know', () => {
    const facts = { name: 'Acme', managedFirewall: true };
    addModuleProvider('acme', { ...facts, billsStoppedServers: true });
    addModuleProvider('silent', facts);
    expect(costWhileStopped('acme')).toContain('saves nothing');
    expect(costWhileStopped('silent')).toContain('depends on who hosts it');
  });

  it.each(['byos', 'contabo', 'aws'])('claims nothing about %s', (provider) => {
    expect(costWhileStopped(provider)).toContain('depends on who hosts it');
  });
});

describe('the currency of a provider', () => {
  const facts = { name: 'Acme', managedFirewall: true };
  const rules = {
    currency: 'USD',
    cycle: 'hourly',
    stoppedServersBilled: true,
    monthlyCap: true,
    vatIncluded: false,
    addressBilled: false,
    systemDiskBilled: false,
  };

  it('is the one its module publishes prices in', () => {
    addModuleProvider('dollars', { ...facts, billing: rules });
    expect(currencyOf('dollars')).toBe('USD');
    expect(billingOf('dollars')).toMatchObject({
      currency: 'USD',
      capsAtMonthlyPrice: true,
      vat: 'excluded',
      billsStoppedServers: true,
    });
  });

  it('leaves a provider whose module declares no bill unpriced', () => {
    addModuleProvider('free', facts);
    expect(billingOf('free')).toBeNull();
    expect(currencyOf('free')).toBe('EUR');
  });

  it('is written with each amount', () => {
    expect(money(8.99, 'EUR')).toBe('€8.99');
    expect(money(24, 'USD', 2)).toBe('$24.00');
    expect(money(12, 'CHF', 2)).toBe('12.00 CHF');
  });
});
