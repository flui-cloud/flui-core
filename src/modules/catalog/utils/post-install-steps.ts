import {
  CatalogPostInstallStep,
  CatalogSpec,
} from '../interfaces/catalog-manifest.interface';
import { isOptionOn } from './catalog-options.util';

/** What a last step of an install can only do with an address or a sign-in of the application. */
export interface StepNeeds {
  signIn: boolean;
  /** It calls the application at its public address. */
  calls: boolean;
  ownAddress: boolean;
  addressesOf: string[];
}

export function stepNeeds(step: CatalogPostInstallStep): StepNeeds {
  const text = JSON.stringify(step);
  return {
    signIn: /\{\{\s*oidc\./.test(text),
    calls: !!step.http,
    ownAddress: /\{\{\s*install\.resolvedFqdn/.test(text),
    addressesOf: [...text.matchAll(/\{\{\s*components\.([^}]+?)\.fqdn/g)].map(
      ([, component]) => component,
    ),
  };
}

export function stepApplies(
  step: CatalogPostInstallStep,
  spec: CatalogSpec,
  chosen: {
    authMode?: string | null;
    options?: Record<string, boolean> | null;
  },
): boolean {
  const { authMode: gate, option } = step.when ?? {};
  if (gate !== undefined) {
    const mode =
      chosen.authMode ?? spec.auth?.default ?? spec.auth?.mode ?? 'native';
    if (!([gate].flat() as string[]).includes(mode)) return false;
  }
  return !option || isOptionOn(spec, chosen.options, option);
}
