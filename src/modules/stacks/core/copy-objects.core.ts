import { claimNameForVolume } from '../../applications/services/application-manifest-generator.service';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { poolerNames } from '../../applications/utils/db-pooler.core';

export type ObjectKind =
  | 'workload'
  | 'service'
  | 'secret'
  | 'configuration'
  | 'volume'
  | 'scheduled job'
  | 'automatic scaling';

export interface ObjectName {
  kind: ObjectKind;
  name: string;
}

export type ObjectOwner = Pick<ApplicationEntity, 'slug' | 'workloadKind'> & {
  volumes?: Array<{ name: string; claimNameOverride?: string }> | null;
  pooled?: boolean;
};

/**
 * Every object Flui can make for an application, made or not: two applications
 * may not share a single one of these names in the same space.
 */
export function objectNames(
  owner: ObjectOwner,
  jobs: string[] = [],
): ObjectName[] {
  const { slug } = owner;
  const pooler = poolerNames(slug);
  const of = (kind: ObjectKind, ...names: string[]): ObjectName[] =>
    names.map((name) => ({ kind, name }));
  return [
    ...of('workload', slug, `${slug}-ha`),
    ...of(
      'service',
      `${slug}-svc`,
      `${slug}-headless`,
      `${slug}-ha-rw`,
      `${slug}-ha-ro`,
      `${slug}-ha-r`,
    ),
    ...of(
      'secret',
      `${slug}-secret`,
      `${slug}-ghcr-pull`,
      `${slug}-binlog-shipper`,
    ),
    ...of('configuration', `${slug}-config`),
    ...of(
      'volume',
      ...(owner.volumes ?? []).map((v) => claimNameForVolume(owner, v)),
    ),
    ...of('scheduled job', ...jobs),
    ...of('automatic scaling', `${slug}-hpa`, `${slug}-queue`),
    ...(owner.pooled
      ? [
          ...of('workload', pooler.deployment),
          ...of('service', pooler.service, pooler.upstream),
          ...of('secret', pooler.secret),
        ]
      : []),
  ];
}

export const objectKey = ({ kind, name }: ObjectName): string =>
  `${kind}/${name}`;
