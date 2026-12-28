import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { EndpointType } from '../../dns/enums/endpoint-type.enum';
import type { CloneAddress } from './clone-address.core';
import { type CopyNote, noteOf } from './copy-notes.core';
import type { CopyRemap } from './copy-remap.core';
import type { StackSnapshot } from './stack-snapshot.core';

export function aboutPlace(
  snapshot: StackSnapshot,
  { destination, components, afterAddress }: CopyRemap,
  withData: boolean,
): CopyNote[] {
  const { source } = snapshot;
  const noted: CopyNote[] = [];
  if (destination.clusterId === source.clusterId) {
    noted.push(
      destination.projectId === source.projectId
        ? noteOf(
            'can_reach_original',
            'The copy is in the same project as the original, and nothing separates their networks: each can reach the other. Whoever can change the applications of the project can change both.',
          )
        : noteOf(
            'can_reach_original',
            'The copy is in another project of the same cluster. Projects do not have separate networks, so the copy and the original can still reach each other.',
          ),
    );
  }
  if (components.some(isBuiltFromGit)) {
    noted.push(
      withData
        ? noteOf(
            'init_steps_run',
            'The steps under `init` of flui.yaml are run once, before any application of the copy starts: those on `empty`, sample data included, where the data they work on starts empty, and those on `restored` everywhere else. A later release of the copy runs none.',
          )
        : noteOf(
            'init_steps_not_run',
            'The steps under `init` of flui.yaml are not run in a permanent copy: it starts without the migrations and the sample data they would make, unless its applications do that themselves.',
          ),
    );
  }
  if (afterAddress.length) {
    noted.push(
      noteOf(
        'address_to_fill',
        `These hold a public address of the original and stay empty until you fill them in with the new one: ${afterAddress.map((v) => `${v.variable} of "${v.component}"`).join(', ')}.`,
      ),
    );
  }
  return noted;
}

const isBuiltFromGit = ({ source }: CopyRemap['components'][number]) =>
  (source.configuration as { sourceConfig?: { type?: string } }).sourceConfig
    ?.type === ApplicationSourceType.GIT_BUILD;

const named = (components: CopyRemap['components']) =>
  components.map((c) => `"${c.source.label}"`).join(', ');

/** What each component answers on in the copy, where that is not what a reader would expect. */
export function aboutAddresses(
  { components }: CopyRemap,
  addresses: Map<string, CloneAddress>,
): CopyNote[] {
  const of = (...kinds: CloneAddress['kind'][]) =>
    components.flatMap((c) => {
      const address = addresses.get(c.source.applicationId);
      return kinds.includes(address.kind) ? [{ component: c, address }] : [];
    });
  const listed = (found: ReturnType<typeof of>) =>
    named(found.map((f) => f.component));
  const noted: CopyNote[] = [];
  const fresh = of('new');
  const ruled = fresh.filter(
    ({ address }) => address.kind === 'new' && address.rules,
  );
  const catalog = of('catalog');
  const none = of('none').filter((f) =>
    f.component.source.addresses.some((a) => a.type !== EndpointType.INTERNAL),
  );
  if (fresh.length) {
    noted.push(
      noteOf(
        'public_address',
        `Reachable from the internet in the copy too, at a new address given with the first release: ${listed(fresh)}.`,
      ),
    );
  }
  if (ruled.length) {
    noted.push(
      noteOf(
        'same_access_rules',
        `The new address has the access rules of the original from the first moment: ${listed(ruled)}.`,
      ),
    );
  }
  for (const { component, address } of of('closed')) {
    if (address.kind !== 'closed') continue;
    noted.push(
      noteOf(
        'starts_inside',
        `"${component.source.label}" starts reachable only from inside the cluster, because ${address.why}. Make it public once the copy runs, with the rules you want.`,
      ),
    );
  }
  if (catalog.length) {
    noted.push(
      noteOf(
        'no_public_address',
        `Applications from the catalog have no public address in a copy until you add one: ${listed(catalog)}.`,
      ),
    );
  }
  if (none.length) {
    noted.push(
      noteOf(
        'no_public_address',
        `Reachable at a public address in the original, and at none in the copy until you give it one: ${listed(none)}.`,
      ),
    );
  }
  return noted;
}
