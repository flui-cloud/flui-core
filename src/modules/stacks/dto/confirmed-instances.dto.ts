import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsOptional, IsUUID } from 'class-validator';

/** The temporary instances the person was shown, and confirmed go too. */
export class ConfirmedInstancesDto {
  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    description:
      'Ids of the temporary instances to remove as well, with their data. All of them, as the refusal lists them: with any left out nothing is removed.',
  })
  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  removeInstances?: string[];
}

/** Anything there but an empty list: what it holds is checked after the question is asked. */
export function asksForInstances(body: unknown): boolean {
  const named = (body as { removeInstances?: unknown } | null | undefined)
    ?.removeInstances;
  return named != null && !(Array.isArray(named) && !named.length);
}

/** For the question an agent has to put to a person first. */
export function instancesClause(body: unknown): string | undefined {
  const count = (body as ConfirmedInstancesDto | undefined)?.removeInstances
    ?.length;
  if (!count) return undefined;
  return `also remove ${count === 1 ? '1 temporary instance' : `${count} temporary instances`} of it, with the data inside`;
}
