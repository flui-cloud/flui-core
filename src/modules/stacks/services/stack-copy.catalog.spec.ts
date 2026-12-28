jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { CatalogInstallProcessor } from '../../catalog/processors/catalog-install.processor';
import { CatalogSchemaValidatorService } from '../../catalog/services/catalog-schema-validator.service';
import { CatalogSecretGeneratorService } from '../../catalog/services/catalog-secret-generator.service';
import { CatalogTemplateResolverService } from '../../catalog/services/catalog-template-resolver.service';
import { STACK_ID, copyWorld, id, seal } from '../testing/stack-copy-world';

const SEEDS = join(__dirname, '../../catalog/seed');
const NS = 'p-shop';

/** The rows the catalog leaves behind, made by the code that makes them. */
function installed(file: string) {
  const w = copyWorld();
  const manifest = new CatalogSchemaValidatorService().validate(
    load(readFileSync(join(SEEDS, file), 'utf8')),
  ) as any;
  const processor = Object.assign(
    Object.create(CatalogInstallProcessor.prototype),
    {
      logger: { log: () => {}, warn: () => {} },
      templateResolver: new CatalogTemplateResolverService(),
      secretGenerator: Object.assign(new CatalogSecretGeneratorService(), {
        rsaPrivateKey: () => 'an rsa key 0123456789',
        certificate: () => 'a certificate 0123456789',
        bcrypt: () => 'a hash 0123456789',
      }),
    },
  );
  const { spec, metadata } = manifest;
  const definition = {
    id: id(33),
    slug: metadata.id,
    version: metadata.version,
    category: metadata.category,
    appType: spec.type,
    ownerUserId: null,
    manifest,
  };
  const slug = `${metadata.id}-a7b8c9`;
  const install = {
    ...w.tables.installs[0],
    id: id(23),
    slug,
    displayName: metadata.name,
    componentName: 'thing',
    catalogAppDefinitionId: id(33),
    resolvedFqdn: 'thing.example.com',
    userInputs: {} as Record<string, string>,
    definition,
  };
  const secrets: string[] = [];
  const parts: any[] = spec.components ?? [{ ...spec, name: null }];
  for (const { valueFrom, name } of parts.flatMap((p) => p.env ?? [])) {
    if (valueFrom?.userInput?.sensitive) {
      install.userInputs[name] = `chosen by a person ${name}`;
    }
  }
  const slugOf = (part: string | null) =>
    part ? `${slug}-${part}` : `${slug}-d1e2f3`;
  const context = (part: any, components: object = {}) => {
    const env = processor.resolveEnv(part.env ?? [], install);
    return {
      env,
      ctx: {
        app: {
          id: slug,
          slug: slugOf(part.name),
          namespace: NS,
          domain: 'thing.example.com',
        },
        env: Object.fromEntries(env.map((e: any) => [e.name, e.value])),
        self: {
          host: `${slugOf(part.name)}-svc.${NS}.svc.cluster.local`,
          fqdn: 'thing.example.com',
          env: Object.fromEntries(env.map((e: any) => [e.name, e.value])),
        },
        components,
        deps: new Proxy(
          {},
          {
            get: (_, alias: string) => ({
              host: `dep-${alias}-svc.${NS}.svc.cluster.local`,
              port: '5432',
              env: new Proxy({}, { get: () => 'umami' }),
            }),
          },
        ),
      },
    };
  };
  // One reads what another was given, so they are resolved in the order they are made.
  const components: Record<string, object> = Object.fromEntries(
    parts.map((p) => [
      p.name,
      {
        host: `${slugOf(p.name)}-svc.${NS}.svc.cluster.local`,
        fqdn: 'thing.example.com',
        env: {},
      },
    ]),
  );
  const made: any[] = [];
  const make = (part: any) => {
    if (made.some((m) => m.part === part)) return;
    for (const name of part.dependsOn ?? []) {
      make(parts.find((p) => p.name === name));
    }
    const { env, ctx } = context(part, components);
    const values = env.map((e: any) => ({
      ...e,
      value: processor.templateResolver.resolve(e.value, ctx),
    }));
    const own = Object.fromEntries(values.map((e: any) => [e.name, e.value]));
    components[part.name] = { ...ctx.self, env: own };
    made.push({ part, values, ctx: { ...ctx, env: own } });
  };
  parts.forEach(make);
  const apps = made.map(({ part, values, ctx: all }, i) => {
    for (const v of values) if (v.secret && v.value) secrets.push(v.value);
    const dto = part.name
      ? processor.buildComponentCreateDto(
          definition,
          install,
          part,
          slugOf(part.name),
          values,
          false,
        )
      : processor.buildCreateApplicationDto(
          definition,
          install,
          part,
          values,
          all,
          false,
        );
    const files = part.configFiles?.length
      ? processor.renderConfigFiles(part.configFiles, all)
      : null;
    return {
      ...w.umamiDb,
      ...dto,
      imageRef: dto.sourceConfig.imageRef,
      id: id(100 + i),
      slug: slugOf(part.name),
      componentName: part.name ? `thing-${part.name}` : 'thing',
      configFiles: files,
      currentRevisionId: id(200 + i),
      pooler: null,
      env: values.map((v: any) =>
        v.secret ? { ...v, value: v.value && seal(v.value) } : v,
      ),
    };
  });
  w.tables.apps.splice(0, w.tables.apps.length, ...(apps as never[]));
  w.tables.installs.splice(0, w.tables.installs.length, install as never);
  w.tables.jobs.length = 0;
  w.tables.endpoints.length = 1;
  w.tables.endpoints[0].applicationId = apps.at(-1).id;
  w.tables.endpoints[0].fqdn = 'thing.example.com';
  w.tables.revisions.splice(
    0,
    w.tables.revisions.length,
    ...apps.map(
      (a) =>
        ({
          id: a.currentRevisionId,
          applicationId: a.id,
          imageRef: a.imageRef,
          imageDigest: w.digest('a'),
        }) as never,
    ),
  );
  return { w, secrets, apps, install };
}

describe('a copy of every application of the catalog', () => {
  it.each(readdirSync(SEEDS).filter((f) => f.endsWith('.flui.yaml')))(
    '%s asks a person only for what a person chose',
    async (file) => {
      const { w, secrets, apps, install } = installed(file);
      const snapshot = await w.service.photograph(STACK_ID);
      const written = JSON.stringify(snapshot);
      expect(secrets.filter((s) => written.includes(s))).toEqual([]);

      const usesUdp = file.startsWith('jitsi');
      const destination = w.clone({
        // Its UDP port is taken by the original on the same cluster.
        ...(usesUdp ? { clusterId: 'c2' } : {}),
        addresses: { 'thing.example.com': 'copy.example.org' },
      });
      const remap = await w.service.remap(snapshot, { destination });
      expect(remap.refused).toEqual([]);
      const unasked = remap.needed.filter(
        (n) => !(n.variable in install.userInputs),
      );
      expect(unasked).toEqual([]);
      expect(remap.toConfirm.map((c) => c.variable)).toEqual([]);

      const copied = await w.service.settle(snapshot, remap);
      const manifests = copied.components.map((c) => w.service.manifestsOf(c));
      const left = await w.service.referencesIn(snapshot, remap, manifests);
      // It reads a Kafka that is neither in this stack nor shared by it.
      expect(left.map((r) => r.field)).toEqual(
        file.startsWith('debezium') ? ['variable BOOTSTRAP_SERVERS'] : [],
      );
      const yaml = manifests.flatMap((m) => m.yaml).join('\n');
      for (const app of apps) expect(yaml.includes(app.slug)).toBe(false);
    },
  );
});
