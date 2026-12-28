import { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { AttachedServiceRemoval } from '../interfaces/attached-services.port';

type Verdict = Pick<AttachedServiceRemoval, 'keptFor' | 'unsure' | 'heldBack'>;

/** A service goes only when Flui knows that nobody else uses it, and a person confirmed it. */
export function stays(service: Partial<Verdict>): boolean {
  return (
    !!service.keptFor?.length || !!service.unsure?.length || !!service.heldBack
  );
}

/** The services a removal takes with it, as its operation recorded them when it was confirmed. */
export function servicesTakenBy(
  operation: Pick<InfrastructureOperationEntity, 'metadata'> | null | undefined,
): AttachedServiceRemoval[] {
  const recorded = (operation?.metadata?.attachedServices ??
    []) as AttachedServiceRemoval[];
  return recorded.filter((service) => !stays(service));
}

/** The services a removal leaves, for the same operation. */
export function servicesKeptBy(
  operation: Parameters<typeof servicesTakenBy>[0],
): AttachedServiceRemoval[] {
  const recorded = (operation?.metadata?.attachedServices ??
    []) as AttachedServiceRemoval[];
  return recorded.filter(stays);
}

/** Their installs: nothing outside this list is removed, whatever is found later. */
export function installsTakenBy(
  operation: Parameters<typeof servicesTakenBy>[0],
): string[] {
  return servicesTakenBy(operation)
    .map((service) => service.catalogInstallId)
    .filter((id): id is string => !!id);
}

/** Holds back every service that is not among the ones a person confirmed. */
export function limitedTo(
  services: AttachedServiceRemoval[],
  confirmed: string[] | undefined,
): AttachedServiceRemoval[] {
  if (!confirmed) return services;
  return services.map((service) =>
    stays(service) || confirmed.includes(service.catalogInstallId)
      ? service
      : { ...service, heldBack: true },
  );
}

/** How a removal is told which services its caller was shown. */
export const SERVICES_SHOWN_QUERY = {
  name: 'services',
  required: false,
  description:
    'Install ids of the services the removal preview named, separated by ' +
    'commas. Anything that joined them since is left. Without it, what goes ' +
    'is what is found now.',
} as const;

export function servicesShown(
  query: string | string[] | undefined,
): string[] | undefined {
  if (query === undefined) return undefined;
  return String(query)
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

/** What a removal takes and what it leaves, as the answer to whoever asked for it. */
export function servicesOutcome(
  operation: Parameters<typeof servicesTakenBy>[0],
) {
  return {
    servicesRemoved: servicesTakenBy(operation).map(({ name, block }) => ({
      name,
      block,
    })),
    servicesKept: servicesKeptBy(operation).map((service) => ({
      name: service.name,
      block: service.block,
      reason: whyItStays(service),
    })),
  };
}

/** Why a service is left, as a person reads it. */
export function whyItStays(
  service: Verdict & Pick<AttachedServiceRemoval, 'name' | 'block'>,
): string {
  const subject = `"${service.name}" (${service.block}) stays, because`;
  if (service.heldBack) return `${subject} its removal was not confirmed.`;
  return service.keptFor?.length
    ? `${subject} ${service.keptFor.join(', ')} uses it too.`
    : `${subject} Flui cannot tell whether it is still used: ${service.unsure.join('; ')}.`;
}
