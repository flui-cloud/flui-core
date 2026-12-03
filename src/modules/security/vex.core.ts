/**
 * Flui's "not affected" judgements, kept as an OpenVEX document in the
 * repository and applied by the job that writes the vulnerability file, so an
 * installation, the dashboard and the public page all read the same verdict.
 * Only the subset Flui writes is understood: `not_affected` statements whose
 * products are images (`pkg:oci`) and whose subcomponents name the package the
 * scanner matched, optionally at one installed version.
 */

export const OPENVEX_CONTEXT = 'https://openvex.dev/ns/v0.2.0';

const JUSTIFICATIONS = [
  'component_not_present',
  'vulnerable_code_not_present',
  'vulnerable_code_not_in_execute_path',
  'vulnerable_code_cannot_be_controlled_by_adversary',
  'inline_mitigations_already_exist',
] as const;

export type VexJustification = (typeof JUSTIFICATIONS)[number];

export interface NotAffected {
  justification: VexJustification;
  statement: string;
}

export interface VexStatement {
  vulnerability: { name: string; aliases?: string[] };
  products: Array<{ '@id': string; subcomponents?: Array<{ '@id': string }> }>;
  status: string;
  justification?: string;
  impact_statement?: string;
}

export interface VexDocument {
  '@context': string;
  statements: VexStatement[];
}

interface ImageProduct {
  repository: string;
  tag: string | null;
  digest: string | null;
  packages: Array<{ name: string; version: string | null }>;
}

const DOCKER_HUB =
  /^(docker\.io|registry-1\.docker\.io|registry\.hub\.docker\.com)\/(library\/)?/;

function bareRepository(repository: string): string {
  return repository.replace(DOCKER_HUB, '');
}

/** `ghcr.io/jitsi/jvb:stable-1@sha256:…` → repository, tag and digest. */
export function splitImage(ref: string): {
  repository: string;
  tag: string | null;
  digest: string | null;
} {
  const at = ref.indexOf('@');
  const digest = at === -1 ? null : ref.slice(at + 1);
  const nameTag = at === -1 ? ref : ref.slice(0, at);
  const colon = nameTag.lastIndexOf(':');
  const hasTag = colon > nameTag.lastIndexOf('/');
  return {
    repository: bareRepository(hasTag ? nameTag.slice(0, colon) : nameTag),
    tag: hasTag ? nameTag.slice(colon + 1) : null,
    digest,
  };
}

/** `pkg:golang/github.com/x/y@v1.2.3` → name and version; the type is not compared. */
function parsePackage(purl: string): { name: string; version: string | null } {
  const body = purl.replace(/^pkg:[^/]+\//, '').split(/[?#]/)[0];
  const at = body.lastIndexOf('@');
  return at === -1
    ? { name: decodeURIComponent(body), version: null }
    : {
        name: decodeURIComponent(body.slice(0, at)),
        version: decodeURIComponent(body.slice(at + 1)),
      };
}

/** `pkg:oci/jvb@sha256:…?repository_url=ghcr.io/jitsi/jvb&tag=stable-1` */
function parseImageProduct(
  product: VexStatement['products'][number],
): ImageProduct {
  const id = product['@id'];
  if (!id.startsWith('pkg:oci/')) {
    throw new Error(`Only image products (pkg:oci) are supported, got ${id}`);
  }
  const [path, query = ''] = id.slice('pkg:oci/'.length).split('?');
  const params = new URLSearchParams(query);
  const repositoryUrl = params.get('repository_url');
  if (!repositoryUrl) {
    throw new Error(`${id} names no repository_url`);
  }
  const at = path.indexOf('@');
  return {
    repository: bareRepository(repositoryUrl),
    tag: params.get('tag'),
    digest: at === -1 ? null : decodeURIComponent(path.slice(at + 1)),
    packages: (product.subcomponents ?? []).map((s) => parsePackage(s['@id'])),
  };
}

function validateStatement(s: VexStatement): void {
  const name = s?.vulnerability?.name;
  if (!name) throw new Error('A statement names no vulnerability');
  if (s.status !== 'not_affected') {
    throw new Error(`${name}: only not_affected statements are supported`);
  }
  if (!JUSTIFICATIONS.includes(s.justification as VexJustification)) {
    throw new Error(`${name}: unknown justification ${s.justification}`);
  }
  if (!s.impact_statement?.trim()) {
    throw new Error(`${name}: a not_affected statement needs its reason`);
  }
  if (!Array.isArray(s.products) || s.products.length === 0) {
    throw new Error(`${name}: no products`);
  }
  for (const p of s.products) {
    if (!p.subcomponents?.length) {
      throw new Error(`${name}: ${p['@id']} names no package`);
    }
    parseImageProduct(p);
  }
}

/** Throws on anything Flui would apply wrongly, so a malformed document fails the job. */
export function validateVex(doc: unknown): VexDocument {
  const d = doc as VexDocument | null;
  if (d?.['@context'] !== OPENVEX_CONTEXT || !Array.isArray(d.statements)) {
    throw new Error(`Not an OpenVEX document (${OPENVEX_CONTEXT})`);
  }
  d.statements.forEach(validateStatement);
  return d;
}

function covers(
  product: ImageProduct,
  image: ReturnType<typeof splitImage>,
  finding: { package: string; installed: string },
): boolean {
  if (product.repository !== image.repository) return false;
  if (product.tag && product.tag !== image.tag) return false;
  if (product.digest && product.digest !== image.digest) return false;
  return product.packages.some(
    (p) =>
      p.name === finding.package &&
      (p.version === null || p.version === finding.installed),
  );
}

/** The judgement covering this finding of this image, if one does. */
export function notAffectedFor(
  doc: VexDocument,
  imageRef: string,
  finding: { id: string; package: string; installed: string },
): NotAffected | null {
  const image = splitImage(imageRef);
  const statement = doc.statements.find(
    (s) =>
      [s.vulnerability.name, ...(s.vulnerability.aliases ?? [])].includes(
        finding.id,
      ) && s.products.some((p) => covers(parseImageProduct(p), image, finding)),
  );
  return statement
    ? {
        justification: statement.justification as VexJustification,
        statement: statement.impact_statement as string,
      }
    : null;
}
