import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import type { HeldBack } from '../core/copy-variables.core';
import type { ChosenVersion } from '../core/copy-versions.core';
import type { CopyRemap, PlannedComponent } from '../core/copy-remap.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { Withheld, startsWith } from '../data/definitions/definitions.core';
import type { ForeseenRealData, Held } from '../data/real/real-data.core';
import { CopyNoteDto, NOTED } from './copy-note.dto';
import { saidIn } from '../core/copy-notes.core';
import { type CloneAddress } from '../core/clone-address.core';

const WHY: Record<Exclude<HeldBack, 'address'>, string> = {
  secret: 'A password or key of the original, which is not copied.',
  chosen: 'Chosen by a person when the original was installed.',
  waiting: 'It has no value in the original either.',
  shared:
    'Read from a service the stack shares, whose passwords are not given to copies.',
  fork: 'A value of the original, which code of another repository is not given. The flui.yaml of the pull request can declare one.',
};

export class CopyPlanComponentDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({
    description: 'Its own name in the copy.',
    example: 'api-k3x9ab',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  slug: string;

  @ApiProperty({
    description:
      'What it is called. A permanent copy has a name of its own, so a deploy of the original never updates it.',
    example: 'Shop API-k3x9ab',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  title: string;

  @ApiProperty({
    enum: ['current', 'branch', 'tag', 'commit', 'pull_request', 'artifact'],
    description: 'Where its version comes from.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  from: ChosenVersion['from'];

  @ApiProperty({
    description: 'The branch, commit, pull request, tag or digest.',
    example: '4f1c2e9',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  version: string;

  @ApiProperty({
    description: 'True when its image has to be built before the copy starts.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  toBuild: boolean;

  @ApiProperty({
    type: [String],
    description: 'Its volumes. The copy starts with every one of them empty.',
    example: ['data'],
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  volumes: string[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'What is in it when the copy starts, and what of the original is not. Null when it keeps nothing.',
    example:
      'The topics of the original with their partitions and settings. No messages, no reading positions, no access rules.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  startsWith: string | null;

  @ApiProperty({
    type: [String],
    description: 'Copied switched off, to be turned on one by one.',
    example: ['nightly-report'],
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  scheduledJobs: string[];

  @ApiProperty({
    type: [String],
    description: 'Its public addresses in the copy, when they are known.',
  })
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER, { screenOnly: true })
  addresses: string[];

  @ApiProperty({
    description:
      'True when a permanent copy of it gets a public address of its own, with the access rules of the original if it has any. Always false in a temporary instance, whose addresses are in `addresses`.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  opensToInternet: boolean;
}

export class CopyPlanSharedDto {
  @ApiProperty({ example: 'mail' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({
    description:
      'The application or address the copy uses together with the original.',
  })
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  uses: string;
}

export class CopyPlanVariableDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({ example: 'STRIPE_KEY' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  variable: string;
}

export class CopyPlanNeededDto extends CopyPlanVariableDto {
  @ApiProperty({ description: 'Why the copy does not have it already.' })
  @Sensitivity(Sensitivity.PUBLIC)
  reason: string;
}

export class CopyPlanToConfirmDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({
    description:
      'Where the address is. The answer for a command or a file is given under this name.',
    example: 'start command',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  field: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The variable, when it is in one.',
    example: 'PARTNER_URL',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  variable: string | null;

  @ApiProperty({
    description:
      'True when the copy cannot be made without an answer. Otherwise a variable is left out until there is one, and a scheduled job is copied switched off.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  required: boolean;
}

export class CopyPlanRefusalDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Where it is. Never what is written there.',
    example: 'variable DATABASE_URL',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  field: string | null;

  @ApiProperty({ example: 'It points at "db" of the original stack.' })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  reason: string;
}

/** What a copy of a stack would be. It holds no value of any variable. */
export class StackCopyPlanDto {
  @ApiProperty({
    description: 'False when something below has to change first.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  possible: boolean;

  @ApiProperty({ enum: ['instance', 'clone'] })
  @Sensitivity(Sensitivity.PUBLIC)
  kind: 'instance' | 'clone';

  @ApiProperty({ format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  takenAt: string;

  @ApiProperty({
    description:
      'Changes when the original does, so two plans can be told apart.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  fingerprint: string;

  @ApiProperty({ type: [CopyPlanComponentDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  creates: CopyPlanComponentDto[];

  @ApiProperty({
    type: [CopyPlanSharedDto],
    description: 'Used by the copy and the original together.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  shares: CopyPlanSharedDto[];

  @ApiProperty({
    type: [CopyPlanVariableDto],
    description: 'Passwords and keys Flui makes anew for the copy.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  generated: CopyPlanVariableDto[];

  @ApiProperty({
    type: [CopyPlanNeededDto],
    description: 'Values only a person can give.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  needed: CopyPlanNeededDto[];

  @ApiProperty({
    type: [CopyPlanToConfirmDto],
    description:
      'Addresses outside the stack, which the copy would use too once someone says it may.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  toConfirm: CopyPlanToConfirmDto[];

  @ApiProperty({
    type: [CopyPlanVariableDto],
    description:
      'Variables the copy takes from the original as they are. Give another value to any that should not be the same, such as a bucket or a password Flui does not recognise.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  copiedAsIs: CopyPlanVariableDto[];

  @ApiProperty({
    type: [CopyPlanVariableDto],
    description: 'Filled in when the copy gets its public address.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  afterAddress: CopyPlanVariableDto[];

  @ApiProperty({ type: [CopyPlanRefusalDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  refused: CopyPlanRefusalDto[];

  @ApiProperty({
    type: [String],
    description: 'Names of the copy that something else already has.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  taken: string[];

  @ApiProperty({ type: [String] })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];

  @ApiProperty({ type: [CopyNoteDto], description: NOTED })
  @Sensitivity(Sensitivity.PUBLIC)
  noted: CopyNoteDto[];

  @ApiProperty({
    description:
      'True when the copy is given a key of the original, and so may not reach the internet.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  closedNetwork: boolean;
}

export const neededOf = (needed: CopyRemap['needed']): CopyPlanNeededDto[] =>
  needed.map(({ component, variable, why }) => ({
    component,
    variable,
    reason: WHY[why as keyof typeof WHY],
  }));

export function copyPlanDto(
  snapshot: StackSnapshot,
  remap: CopyRemap,
  /** The components of which something of the original would come along, and why it does not. Left out for a copy without any of it. */
  withheld?: ReadonlyMap<string, Withheld | null>,
  /** Where each answers in a permanent copy, by application of the original. */
  addresses?: ReadonlyMap<string, CloneAddress>,
): StackCopyPlanDto {
  return {
    possible:
      !remap.refused.length &&
      !remap.clashes.length &&
      !remap.toConfirm.some((c) => c.required),
    kind: remap.destination.kind,
    takenAt: snapshot.takenAt,
    fingerprint: snapshot.fingerprint,
    creates: remap.components.map((c) => ({
      ...componentDto(c, remap.destination.kind === 'clone', withheld),
      opensToInternet: addresses?.get(c.source.applicationId)?.kind === 'new',
    })),
    shares: remap.shared.map((s) => ({
      name: s.name,
      uses: s.application?.name ?? s.address ?? '',
    })),
    generated: remap.generated,
    needed: neededOf(remap.needed),
    toConfirm: remap.toConfirm,
    copiedAsIs: remap.copiedAsIs,
    afterAddress: remap.afterAddress,
    refused: remap.refused,
    taken: remap.clashes,
    ...saidIn(remap.noted),
    closedNetwork: remap.carriesSourceKeys,
  };
}

function componentDto(
  { source, slug, title, version, jobs, addresses }: PlannedComponent,
  permanent: boolean,
  withheld?: ReadonlyMap<string, Withheld | null>,
): Omit<CopyPlanComponentDto, 'opensToInternet'> {
  const { volumes } = source.configuration as { volumes?: { name: string }[] };
  const empty = volumes?.length
    ? 'Empty: nothing of the original is in it.'
    : null;
  return {
    name: source.label,
    slug,
    title,
    from: version?.from ?? 'current',
    version: version?.ref ?? '',
    toBuild: !!version && !version.image,
    volumes: (volumes ?? []).map((v) => v.name),
    startsWith: withheld
      ? startsWith(
          source,
          withheld.get(source.applicationId) ?? null,
          permanent,
        )
      : empty,
    scheduledJobs: jobs.map((j) => j.name),
    addresses: addresses.flatMap((a) => (a.host ? [a.host] : [])),
  };
}

const FILLED: Record<Held | 'data', string> = {
  data: 'The data of the original.',
  messages:
    'What is set up in the original, with its messages and the places of their readers. No access rules or accounts.',
  secrets:
    'The secrets and access policies of the original, opened with keys of its own. No keys, access tokens or ways to sign in of the original.',
  approximate:
    'The files of the original, taken while it goes on using them: they are not all of the same moment.',
};

/** The same components, the databases that are filled from the original said as such. */
export const withCopied = (
  creates: CopyPlanComponentDto[],
  { databases, choices }: Pick<ForeseenRealData, 'databases' | 'choices'>,
): CopyPlanComponentDto[] =>
  creates.map((c) => {
    if (!databases.some((d) => d.name === c.name)) return c;
    const held = choices.find((d) => d.component === c.name)?.confirm;
    return { ...c, startsWith: FILLED[held ?? 'data'] };
  });
