import { HttpException } from '@nestjs/common';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { StackManifestComponent } from '../core/stack-manifest.core';
import { StackImportAction } from '../dto/stack-manifest.dto';
import { errorText } from '../../shared/utils/error.util';

/** What a component is in a stack file, and what the file leaves out about it. */
export interface DescribedComponent {
  component: Omit<StackManifestComponent, 'name'>;
  notes: string[];
}

export interface ImportTarget {
  user: AuthenticatedUser;
  projectId: string;
  clusterId: string;
  allowMasterPlacement: boolean;
}

/** What importing one component would do; `create` does it. */
export interface PlannedComponent {
  source: string;
  action: StackImportAction;
  message?: string;
  missing?: string[];
  application?: ApplicationEntity;
  operationId?: string;
  /** The same for two components that would be deployed as one application. */
  identity?: string;
  /** The services it brings with it, by the name its flui.yaml gives them. */
  services?: string[];
  create?: (place: {
    stackId: string;
    componentName: string;
  }) => Promise<{ applicationId?: string; operationId?: string }>;
  /** What a creation that failed left behind. */
  leftBehind?: () => Promise<ApplicationEntity | null>;
}

/** Said of what is there: an import never changes it. */
export function unusedValues(
  given: Record<string, string>,
): string | undefined {
  const names = Object.keys(given);
  if (names.length === 0) return undefined;
  const [values, them] =
    names.length === 1 ? ['value', 'it'] : ['values', 'them'];
  return `It is already there, so the ${values} given for ${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} not used. Change ${them} on the application.`;
}

/** What a refusal says, in one line: a YAML error goes on with the lines around it, secrets included. */
export function reasonOf(error: unknown): string {
  const body = error instanceof HttpException ? error.getResponse() : null;
  const said =
    typeof body === 'object' && body !== null
      ? (body as { message?: string | string[]; errors?: unknown })
      : null;
  const message =
    said?.message ?? (error as Error)?.message ?? errorText(error);
  const [line] = (Array.isArray(message) ? message.join('; ') : message).split(
    '\n',
  );
  return line;
}
