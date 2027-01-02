import * as ts from 'typescript';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

/**
 * Every way into creating an application or an install.
 *
 * Creating is not acting on an application, so no guard that reads the route
 * can ask where the new one lands: each handler has to ask it itself. This
 * finds the calls that end in a new application and wants, for a call in a
 * controller, the question asked by the handler that makes it; for a call
 * anywhere else, a line below saying who asked. A new caller fails here until
 * one of the two is true.
 */
const SRC = join(__dirname, '..', '..');

const CREATES: Record<string, readonly string[]> = {
  'Repository<ApplicationEntity>': ['create', 'insert', 'upsert'],
  'Repository<CatalogInstallEntity>': ['create', 'insert', 'upsert'],
  ApplicationService: ['create'],
  ApplicationsRepository: ['create'],
  CatalogInstallRepository: ['create'],
  CatalogInstallerService: ['install', 'installBuildingBlock'],
  ApplicationDeployService: ['createFromBuild'],
  ApplicationSourceDeployService: [
    'deployFromYaml',
    'prepareApplicationFromYaml',
  ],
  RepoApplyService: ['apply'],
  AppBuildService: ['triggerStandaloneBuild'],
  RestoreJobsService: ['create'],
  DbPitrService: ['restore', 'restoreArtifact'],
  DbMigrationService: ['create'],
  AppMigrationService: ['create'],
  FullMigrationService: ['create'],
  SystemAppCatalogService: ['discoverSystemApps'],
  AuthzInstallService: ['install'],
  ClusterAuthzInstallRepository: ['create'],
};

const ASKS = ['assertCanCreate', 'assertCanMigrate'] as const;

/** The routes, and the question each one asks. */
const ROUTES: Record<string, string> = {
  'ApplicationsController.create': 'assertCanCreate',
  'ApplicationsController.deployFromYaml': 'assertCanCreate',
  'ApplicationsController.validateManifest': 'writes nothing',
  'ApplicationsController.discoverSystemApps':
    'behind the infrastructure section: records the parts of Flui itself',
  'AuthzInstallController.install':
    'behind the infrastructure section: a part of Flui',
  'StandaloneBuildsController.triggerStandaloneBuild': 'assertCanCreate',
  'CatalogController.install': 'assertCanCreate',
  'CatalogController.installFromYaml': 'assertCanCreate',
  'RepositoriesController.applyRepositoryMap': 'assertCanCreate',
  'RestoreJobsController.create': 'assertCanCreate',
  'BackupArtifactsController.restoreDatabase': 'assertCanCreate',
  'DbPitrController.restore': 'assertCanCreate',
  'DbMigrationController.create': 'assertCanMigrate',
  'AppMigrationController.create': 'assertCanMigrate',
  'FullMigrationController.create': 'assertCanMigrate',
};

/** The callers that are not a route, and where the question was asked. */
const ELSEWHERE: Record<string, string> = {
  'applications/services/application.service.ts': 'the service itself',
  'applications/services/application-deploy.service.ts':
    'ApplicationsController.create',
  'applications/services/application-source-deploy.service.ts':
    'ApplicationsController.deployFromYaml',
  'applications/services/system-app-catalog.service.ts':
    'ApplicationsController.discoverSystemApps, and Flui at start',
  'attached-services/services/attached-services-resolver.service.ts':
    'the deploy of the application the service is attached to, in its project',
  'auth/seeders/bootstrap.seeder.ts': 'Flui at start, for its own parts',
  'authz/processors/authz-install.processor.ts':
    'POST /authz/install, for a part of Flui',
  'authz/services/authz-install.service.ts': 'AuthzInstallController.install',
  'backups/processors/db-restore/restore-database.ts':
    'the routes that create a restore job',
  'backups/services/db-pitr.service.ts':
    'DbPitrController.restore, BackupArtifactsController.restoreDatabase',
  'catalog/processors/catalog-install.processor.ts':
    'whoever queued the install',
  'catalog/services/catalog-dependency-resolver.service.ts':
    'whoever queued the install that needs it, in its project',
  'catalog/services/catalog-installer.service.ts': 'the service itself',
  'db-lifecycle/processors/db-migration.logical.ts':
    'DbMigrationController.create',
  'db-lifecycle/processors/db-migration.physical-copy.ts':
    'DbMigrationController.create',
  'demo/services/demo-orchestrator.service.ts':
    'the operator, in the configuration of the demonstration',
  'full-migration/processors/full-migration.legs.ts':
    'FullMigrationController.create',
  'platform-updates/services/manifest-refresh.service.ts':
    'whoever updates the platform, for the parts of Flui itself',
  'model-access/model-gateway.service.ts':
    'ModelAccessController.give, for a part of Flui in a project of its own',
  'repositories/services/repo-apply.service.ts':
    'RepositoriesController.applyRepositoryMap',
  'stacks/services/stack-catalog-source.service.ts':
    'StacksController, through StackManifestService, in the project it names',
  'stacks/services/stack-repository-source.service.ts':
    'StacksController, through StackManifestService, and the deploy asks again',
};

const HTTP = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'All']);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sources(full);
    return /(?<!\.spec|\.d)\.ts$/.test(entry) ? [full] : [];
  });
}

const FILES = sources(join(SRC, 'modules')).map((path) => ({
  name: path.slice(join(SRC, 'modules').length + 1).replace(/\\/g, '/'),
  ast: ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  ),
}));

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function typesOf(
  root: ts.Node,
  is: (n: ts.Node) => n is ts.ParameterDeclaration | ts.PropertySignature,
): Map<string, string> {
  const types = new Map<string, string>();
  walk(root, (n) => {
    if (is(n) && n.type) types.set(n.name.getText(), n.type.getText());
  });
  return types;
}

/** What the run contexts of the processors carry, shared across their files. */
const CONTEXTS = new Map(
  FILES.filter((f) => f.name.endsWith('.run-context.ts')).flatMap((f) => [
    ...typesOf(f.ast, ts.isPropertySignature),
  ]),
);

function creationsIn(root: ts.Node, injected: Map<string, string>): string[] {
  const found: string[] = [];
  walk(root, (n) => {
    if (!ts.isCallExpression(n)) return;
    const called = n.expression;
    if (!ts.isPropertyAccessExpression(called)) return;
    const receiver = called.expression;
    if (!ts.isPropertyAccessExpression(receiver)) return;
    const onThis = receiver.expression.kind === ts.SyntaxKind.ThisKeyword;
    const type = (onThis ? injected : CONTEXTS).get(receiver.name.text);
    if (type && CREATES[type]?.includes(called.name.text)) {
      found.push(`${type}.${called.name.text}`);
    }
  });
  return found;
}

interface Handler {
  name: string;
  creates: boolean;
  asks: string[];
}

function handlersOf(
  node: ts.ClassDeclaration,
  injected: Map<string, string>,
): Handler[] {
  const methods = new Map(
    node.members
      .filter(ts.isMethodDeclaration)
      .map((m) => [m.name.getText(), m] as const),
  );
  const reach = (method: ts.MethodDeclaration, seen = new Set<string>()) => {
    const bodies = [method];
    walk(method, (n) => {
      if (!ts.isPropertyAccessExpression(n)) return;
      if (n.expression.kind !== ts.SyntaxKind.ThisKeyword) return;
      const next = methods.get(n.name.text);
      if (!next || seen.has(n.name.text)) return;
      seen.add(n.name.text);
      bodies.push(...reach(next, seen));
    });
    return bodies;
  };
  return [...methods]
    .filter(([, m]) =>
      (ts.getDecorators(m) ?? []).some(
        (d) =>
          ts.isCallExpression(d.expression) &&
          HTTP.has(d.expression.expression.getText()),
      ),
    )
    .map(([name, m]) => {
      const bodies = reach(m);
      const text = bodies.map((b) => b.getText()).join('\n');
      return {
        name: `${node.name?.text}.${name}`,
        creates: bodies.some((b) => creationsIn(b, injected).length > 0),
        asks: ASKS.filter((ask) => text.includes(`.${ask}(`)),
      };
    });
}

const handlers: Handler[] = [];
const others = new Set<string>();
for (const { name, ast } of FILES) {
  const injected = typesOf(ast, ts.isParameter);
  if (name.endsWith('.controller.ts')) {
    ast.forEachChild((n) => {
      if (ts.isClassDeclaration(n)) handlers.push(...handlersOf(n, injected));
    });
  } else if (creationsIn(ast, injected).length) {
    others.add(name);
  }
}
const creating = handlers.filter((h) => h.creates);

describe('whatever creates an application asks where it lands', () => {
  it('on every route: a new one belongs in ROUTES, with its question', () => {
    expect(creating.map((h) => h.name).sort()).toEqual(
      Object.keys(ROUTES).sort(),
    );
  });

  it('in the handler itself, unless ROUTES says why not', () => {
    const silent = creating
      .filter((h) => (ASKS as readonly string[]).includes(ROUTES[h.name]))
      .filter((h) => !h.asks.includes(ROUTES[h.name]));
    expect(silent.map((h) => h.name)).toEqual([]);
  });

  it('and off the routes: a new caller belongs in ELSEWHERE, with who asked', () => {
    expect([...others].sort()).toEqual(Object.keys(ELSEWHERE).sort());
  });
});
