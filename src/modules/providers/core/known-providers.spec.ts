import { validateSync } from 'class-validator';
import {
  IsKnownProvider,
  addModuleProvider,
  isKnownProvider,
} from './known-providers';
import { isProviderOffered, isUnofferedProvider } from './offered-providers';

class Asked {
  @IsKnownProvider()
  provider!: string;

  @IsKnownProvider({ each: true })
  others!: string[];
}

const problems = (provider: string, others: string[] = []) =>
  validateSync(Object.assign(new Asked(), { provider, others })).map(
    (error) => error.property,
  );

describe('the providers this installation knows', () => {
  it('takes one that came as a module only once it is here', () => {
    expect(problems('acme')).toEqual(['provider']);
    expect(isUnofferedProvider('acme')).toBe(true);

    addModuleProvider('acme', { name: 'Acme', managedFirewall: true });

    expect(problems('acme', ['hetzner', 'acme'])).toEqual([]);
    expect(problems('hetzner', ['nobody'])).toEqual(['others']);
    expect(isProviderOffered('acme')).toBe(true);
  });

  it('refuses what is not a name', () => {
    expect(isKnownProvider(undefined)).toBe(false);
    expect(problems('Hetzner')).toEqual(['provider']);
  });
});
