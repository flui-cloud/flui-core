import { ApiClient } from './api-client';
import type { InstanceDefaults } from './instance-settings-input';
import { ConfigStorage } from './config-storage';
import { ProjectClient, ProjectItem } from './project-client';

export interface StackApplication {
  id: string;
  name: string;
  slug: string;
  componentName: string;
  status: string;
}

export interface StackComponent {
  name: string;
  catalogInstallId: string | null;
  applications: StackApplication[];
}

export interface StackSharedDependency {
  name: string;
  applicationId: string | null;
  applicationName: string | null;
  address: string | null;
  onCopy: 'share' | 'ask';
  unavailable: boolean;
  /** Left out by an installation that cannot tell it from one you may not open. */
  deleted?: boolean;
}

export interface Stack {
  id: string;
  /** False for an install or an application nobody has grouped. */
  saved: boolean;
  projectId: string;
  clusterId: string;
  name: string;
  slug: string;
  components: StackComponent[];
  /** It holds applications the caller may not read. */
  partial: boolean;
  sharedDependencies: StackSharedDependency[];
  /** Set while it is being made as a permanent copy of another stack. */
  cloning?: 'making' | 'failed' | 'needs_check' | 'leaving' | null;
  /** Of a permanent copy made with the data of its original. */
  copiedData?: { from: string; at: string; notAnonymized: boolean } | null;
  /** What its temporary instances start from. Left out by an installation without that. */
  instanceDefaults?: InstanceDefaults | null;
}

export interface StackDetail extends Stack {
  notices: Array<{ kind: string; message: string }>;
  /** Absent from an API older than this. */
  previewFiles?: Array<{ applicationId: string; repository: string }>;
}

export interface StackSuggestion {
  applicationId: string;
  name: string;
  slug: string;
  projectId: string | null;
  stackId: string | null;
  reasons: Array<{
    source: string;
    fromApplicationId: string;
    toApplicationId: string;
    variable?: string;
  }>;
}

export interface StackSuggestions {
  applicationId: string;
  components: StackSuggestion[];
  sharedDependencies: StackSuggestion[];
}

export interface ComponentInput {
  applicationId: string;
  name?: string;
}

export interface SharedInput {
  name: string;
  applicationId?: string;
  address?: string;
  onCopy?: 'share' | 'ask';
}

export interface ComponentsInput {
  components: ComponentInput[];
  sharedDependencies?: SharedInput[];
}

export interface StackFile {
  fileName: string;
  manifest: string;
  notes: string[];
}

export interface StackImportInput {
  manifest: string;
  clusterId: string;
  planOnly?: boolean;
  /** By component, then by variable. */
  values?: Record<string, Record<string, string>>;
  sharedDependencies?: Record<string, string>;
  allowMasterPlacement?: boolean;
}

export interface StackImport {
  name: string;
  stackId: string | null;
  planOnly: boolean;
  ok: boolean;
  components: Array<{
    name: string;
    source: string;
    action: string;
    message: string | null;
    missingVariables: string[];
    applicationId: string | null;
    operationId: string | null;
  }>;
  sharedDependencies: Array<{
    name: string;
    found: boolean;
    message: string | null;
  }>;
  notes: string[];
}

const seg = encodeURIComponent;

/** An application from a repository answers only once its services are up. */
const IMPORT_TIMEOUT_MS = 30 * 60_000;

/** An installation older than stacks has no such route, and says so in the framework's words. */
export async function known<T>(call: Promise<T>, what = 'stacks'): Promise<T> {
  try {
    return await call;
  } catch (error) {
    const { statusCode, message } = error as {
      statusCode?: number;
      message: string;
    };
    if (statusCode === 404 && /^Cannot [A-Z]+ \//.test(message)) {
      throw new Error(
        `This version of Flui has no ${what}. Update it to use them.`,
      );
    }
    throw error;
  }
}

export class StackClient {
  constructor(
    readonly api: ApiClient,
    private readonly projects: ProjectClient,
  ) {}

  static fromConfig(): StackClient {
    const cfg = new ConfigStorage();
    const api = new ApiClient({
      baseUrl: cfg.getApiUrlOrThrow(),
      apiKey: cfg.getApiKeyOrThrow(),
    });
    return new StackClient(api, new ProjectClient(api));
  }

  /** The project named, or the only one there is. */
  async project(ref?: string): Promise<ProjectItem> {
    const projects = await this.projects.list();
    if (ref) {
      const id = await this.projects.resolveId(ref);
      return projects.find((p) => p.id === id);
    }
    if (projects.length === 1) return projects[0];
    throw new Error(
      projects.length === 0
        ? 'No projects yet, so there are no stacks. Your first application creates your personal project.'
        : `Say which project with --project: ${projects.map((p) => p.slug).join(', ')}`,
    );
  }

  list(projectId: string): Promise<Stack[]> {
    return known(this.api.get(`/projects/${seg(projectId)}/stacks`));
  }

  get(projectId: string, stackId: string): Promise<StackDetail> {
    return known(this.api.get(this.at(projectId, stackId)));
  }

  create(
    projectId: string,
    input: ComponentsInput & { name: string },
  ): Promise<StackDetail> {
    return known(this.api.post(`/projects/${seg(projectId)}/stacks`, input));
  }

  setInstanceDefaults(
    projectId: string,
    stackId: string,
    defaults: InstanceDefaults,
  ): Promise<StackDetail> {
    return known(
      this.api.put(
        `${this.at(projectId, stackId)}/instance-defaults`,
        defaults,
      ),
    );
  }

  rename(
    projectId: string,
    stackId: string,
    name: string,
  ): Promise<StackDetail> {
    return known(this.api.patch(this.at(projectId, stackId), { name }));
  }

  setComponents(
    projectId: string,
    stackId: string,
    input: ComponentsInput,
  ): Promise<StackDetail> {
    return known(
      this.api.put(`${this.at(projectId, stackId)}/components`, input),
    );
  }

  /** `removeInstances`: its temporary instances a person confirmed go too. */
  async dissolve(
    projectId: string,
    stackId: string,
    removeInstances: string[] = [],
  ): Promise<void> {
    await known(
      removeInstances.length
        ? this.api.delete(this.at(projectId, stackId), {
            data: { removeInstances },
          })
        : this.api.delete(this.at(projectId, stackId)),
    );
  }

  suggest(projectId: string, applicationId: string): Promise<StackSuggestions> {
    return known(
      this.api.get(
        `/projects/${seg(projectId)}/stacks/suggestions?applicationId=${seg(applicationId)}`,
      ),
    );
  }

  export(projectId: string, stackId: string): Promise<StackFile> {
    return known(this.api.get(`${this.at(projectId, stackId)}/export`));
  }

  import(projectId: string, input: StackImportInput): Promise<StackImport> {
    return known(
      this.api.post(`/projects/${seg(projectId)}/stacks/import`, input, {
        timeoutMs: IMPORT_TIMEOUT_MS,
      }),
    );
  }

  private at(projectId: string, stackId: string): string {
    return `/projects/${seg(projectId)}/stacks/${seg(stackId)}`;
  }
}
