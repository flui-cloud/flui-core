import { addModuleProvider } from '../../../providers/core/known-providers';
import { providerName } from './provider-name';

describe('providerName', () => {
  it('knows the providers of this code, and those of a module', () => {
    addModuleProvider('acme', { name: 'Acme Cloud', managedFirewall: true });
    expect(providerName('ovh')).toBe('OVHcloud');
    expect(providerName('acme')).toBe('Acme Cloud');
    expect(providerName('other')).toBe('other');
  });
});
