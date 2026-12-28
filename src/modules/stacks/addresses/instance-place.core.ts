import type { CatalogSpec } from '../../catalog/interfaces/catalog-manifest.interface';
import { stepApplies, stepNeeds } from '../../catalog/utils/post-install-steps';
import type { CopyRefusal, StackSnapshot } from '../core/stack-snapshot.core';
import { type CopyNote, noteOf } from '../core/copy-notes.core';

const DEDICATED_CLASS = 'flui-local';

export function versionOf(kubelet: string | undefined): string | null {
  return /^v?(\d+\.\d+)/.exec(kubelet ?? '')?.[1] ?? null;
}

const numbers = (version: string) => version.split('.').map(Number);

export function isOlder(version: string, than: string): boolean {
  const [major, minor] = numbers(version);
  const [otherMajor, otherMinor] = numbers(than);
  return major === otherMajor ? minor < otherMinor : major < otherMajor;
}

/** Where the volumes of a stack can be made on another cluster: the class each kind needs, null for the default one. */
export function classesNeeded(
  snapshot: Pick<StackSnapshot, 'components'>,
): Array<{ component: string; storageClass: string | null }> {
  return snapshot.components.flatMap(({ label, configuration }) => {
    const { volumes, persistenceScope } = configuration as {
      volumes?: unknown[];
      persistenceScope?: string;
    };
    if (!volumes?.length) return [];
    return [
      {
        component: label,
        storageClass: persistenceScope === 'dedicated' ? DEDICATED_CLASS : null,
      },
    ];
  });
}

/** The last steps of what comes from the catalog, where a temporary instance cannot do as the original did. */
export function lastSteps(snapshot: Pick<StackSnapshot, 'installs'>): {
  refused: CopyRefusal[];
  noted: CopyNote[];
} {
  const refused: CopyRefusal[] = [];
  const noted: CopyNote[] = [];
  for (const { label, authMode, options, definition } of snapshot.installs) {
    const spec = (definition.manifest as { spec?: CatalogSpec } | null)?.spec;
    const steps = (spec?.postInstall ?? []).filter((step) =>
      stepApplies(step, spec, { authMode, options }),
    );
    const refuse = (reason: string) =>
      refused.push({
        component: label,
        field: 'last installation step',
        reason,
      });
    if (steps.some((step) => stepNeeds(step).signIn)) {
      refuse(
        'It is set up to sign people in with Flui by itself, and a temporary instance has no sign-in of its own to give it: people sign in before they reach it. Leave it out of the stack, or use one with its own accounts.',
      );
    } else if (authMode === 'oidc') {
      noted.push(
        noteOf(
          'own_sign_in_off',
          `"${label}" signs people in with Flui by itself, which does not work in a temporary instance. Flui asks them to sign in before they reach it.`,
        ),
      );
    }
    if (steps.some((step) => stepNeeds(step).calls)) {
      refuse(
        'It is finished by calling it at its public address, which in a temporary instance only answers people who signed in. Leave it out of the stack.',
      );
    }
  }
  return { refused, noted };
}
