import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import { ProjectEntity } from '../../projects/entities/project.entity';
import {
  StackManifest,
  StackManifestComponent,
} from '../core/stack-manifest.core';
import {
  ImportStackDto,
  StackImportAction,
  StackImportComponentDto,
  StackImportDependencyDto,
  StackImportResponseDto,
} from '../dto/stack-manifest.dto';
import { StackEntity, StackSharedDependency } from '../entities/stack.entity';
import { STACK_IMPORT_BLOCKED_CODE } from '../stack-errors';
import { ImportTarget, PlannedComponent } from './stack-source';

export interface Step {
  component: StackManifestComponent;
  planned: PlannedComponent;
  /** Already in the stack under this name. */
  member: boolean;
}

export interface ImportPlan {
  stack: StackEntity | null;
  /** What the caller may change of a stack that was there. */
  allowed?: ReadonlySet<string>;
  steps: Step[];
  dependencies: Array<{
    dto: StackImportDependencyDto;
    row: StackSharedDependency | null;
  }>;
  notes: string[];
}

export interface ImportRequest {
  manifest: StackManifest;
  target: ImportTarget;
  project: ProjectEntity;
  given: Map<string, Record<string, string>>;
  chosen: Map<string, string>;
}

/** Two files of one repository with one name would be deployed over each other. */
export function blockTwins(steps: Step[]): void {
  const first = new Map<string, string>();
  for (const step of steps) {
    const { identity, source } = step.planned;
    if (!identity) continue;
    const twin = first.get(identity);
    if (!twin) {
      first.set(identity, step.component.name);
      continue;
    }
    step.planned = {
      source,
      action: StackImportAction.BLOCKED,
      message: `It would be the same application as "${twin}": same repository, branch and name. Give it another name with repository.name.`,
    };
  }
}

export function givenValues(
  manifest: StackManifest,
  values: ImportStackDto['values'],
): ImportRequest['given'] {
  const given: ImportRequest['given'] = new Map();
  for (const [name, own] of Object.entries(values ?? {})) {
    const component = manifest.components.find((c) => c.name === name);
    if (!component) {
      throw new BadRequestException(
        `Values were given for "${name}", which is not a component of this file.`,
      );
    }
    if (!own || typeof own !== 'object' || Array.isArray(own)) {
      throw new BadRequestException(
        `The values of "${name}" must be given by variable name.`,
      );
    }
    for (const [variable, value] of Object.entries(own)) {
      if (!component.variables?.includes(variable)) {
        throw new BadRequestException(
          `The file does not list ${variable} among the variables of "${name}".`,
        );
      }
      if (typeof value !== 'string') {
        throw new BadRequestException(
          `The value of ${variable} of "${name}" must be text.`,
        );
      }
    }
    given.set(name, { ...own });
  }
  return given;
}

export function chosenDependencies(
  manifest: StackManifest,
  chosen: ImportStackDto['sharedDependencies'],
): ImportRequest['chosen'] {
  const picked = new Map<string, string>();
  for (const [name, id] of Object.entries(chosen ?? {})) {
    if (
      !manifest.sharedDependencies?.some(
        (d) => d.name === name && d.application,
      )
    ) {
      throw new BadRequestException(
        `The file has no shared dependency called "${name}" that is an application.`,
      );
    }
    if (typeof id !== 'string' || !UUID.test(id)) {
      throw new BadRequestException(
        `Give the shared dependency "${name}" as the id of an application.`,
      );
    }
    picked.set(name, id);
  }
  return picked;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** All or nothing before the first creation: what is known to fail stops the import whole. */
export function assertNothingBlocks(plan: ImportPlan): void {
  const against = [
    ...plan.steps
      .filter((s) => s.planned.action === StackImportAction.BLOCKED)
      .map((s) => `${s.component.name}: ${s.planned.message}`),
    ...plan.dependencies
      .filter((d) => !d.dto.found)
      .map((d) => `${d.dto.name}: ${d.dto.message}`),
  ];
  if (against.length === 0) return;
  throw new HttpException(
    {
      statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
      code: STACK_IMPORT_BLOCKED_CODE,
      message: `Nothing was created. ${against.join(' ')}`,
    },
    HttpStatus.UNPROCESSABLE_ENTITY,
  );
}

export function toResponse(
  { manifest }: ImportRequest,
  plan: ImportPlan,
  stackId?: string,
): StackImportResponseDto {
  const wrong = new Set([StackImportAction.BLOCKED, StackImportAction.FAILED]);
  return {
    name: manifest.metadata.name,
    stackId: stackId ?? plan.stack?.id ?? null,
    planOnly: !stackId,
    ok:
      plan.steps.every((s) => !wrong.has(s.planned.action)) &&
      plan.dependencies.every((d) => d.dto.found),
    components: plan.steps.map(
      ({ component, planned }): StackImportComponentDto => ({
        name: component.name,
        source: planned.source,
        action: planned.action,
        message: planned.message ?? null,
        missingVariables: planned.missing ?? [],
        applicationId: planned.application?.id ?? null,
        operationId: planned.operationId ?? null,
      }),
    ),
    sharedDependencies: plan.dependencies.map((d) => d.dto),
    notes: plan.notes,
  };
}
