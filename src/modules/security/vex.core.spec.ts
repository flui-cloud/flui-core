import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  notAffectedFor,
  OPENVEX_CONTEXT,
  splitImage,
  validateVex,
  VexDocument,
} from './vex.core';

const statement = (over: Record<string, unknown> = {}) => ({
  vulnerability: { name: 'CVE-1' },
  products: [
    {
      '@id': 'pkg:oci/jvb?repository_url=ghcr.io/jitsi/jvb&tag=stable-2',
      subcomponents: [{ '@id': 'pkg:deb/nodejs@26.14.0-1' }],
    },
  ],
  status: 'not_affected',
  justification: 'vulnerable_code_not_present',
  impact_statement: 'Fixed in the Node release this image ships.',
  ...over,
});

const doc = (...statements: unknown[]) =>
  validateVex({ '@context': OPENVEX_CONTEXT, statements });

const finding = { id: 'CVE-1', package: 'nodejs', installed: '26.14.0-1' };

describe('splitImage', () => {
  it('drops the Docker Hub host and library prefix', () => {
    expect(splitImage('docker.io/library/redis:7@sha256:abc')).toEqual({
      repository: 'redis',
      tag: '7',
      digest: 'sha256:abc',
    });
  });

  it('keeps a registry port apart from the tag', () => {
    expect(splitImage('registry:5000/app')).toEqual({
      repository: 'registry:5000/app',
      tag: null,
      digest: null,
    });
  });
});

describe('notAffectedFor', () => {
  it('covers the image, tag and package version the statement names', () => {
    expect(
      notAffectedFor(
        doc(statement()),
        'ghcr.io/jitsi/jvb:stable-2@sha256:abc',
        finding,
      ),
    ).toEqual({
      justification: 'vulnerable_code_not_present',
      statement: 'Fixed in the Node release this image ships.',
    });
  });

  it('stops covering the image once its tag or package version moves', () => {
    const d = doc(statement());
    expect(notAffectedFor(d, 'ghcr.io/jitsi/jvb:stable-3', finding)).toBeNull();
    expect(
      notAffectedFor(d, 'ghcr.io/jitsi/jvb:stable-2', {
        ...finding,
        installed: '26.15.0-1',
      }),
    ).toBeNull();
  });

  it('never covers another image, package or vulnerability', () => {
    const d = doc(statement());
    expect(
      notAffectedFor(d, 'ghcr.io/jitsi/jicofo:stable-2', finding),
    ).toBeNull();
    expect(
      notAffectedFor(d, 'ghcr.io/jitsi/jvb:stable-2', {
        ...finding,
        package: 'node',
      }),
    ).toBeNull();
    expect(
      notAffectedFor(d, 'ghcr.io/jitsi/jvb:stable-2', {
        ...finding,
        id: 'CVE-2',
      }),
    ).toBeNull();
  });

  it('matches an alias and a statement without tag or version', () => {
    const d = doc(
      statement({
        vulnerability: { name: 'GHSA-x', aliases: ['CVE-1'] },
        products: [
          {
            '@id': 'pkg:oci/redis?repository_url=docker.io/library/redis',
            subcomponents: [{ '@id': 'pkg:golang/stdlib' }],
          },
        ],
      }),
    );
    expect(
      notAffectedFor(d, 'redis:7@sha256:abc', {
        id: 'CVE-1',
        package: 'stdlib',
        installed: 'go1.26.0',
      }),
    ).not.toBeNull();
  });

  it('pins a statement to one build when the product names a digest', () => {
    const d = doc(
      statement({
        products: [
          {
            '@id': 'pkg:oci/jvb@sha256%3Aabc?repository_url=ghcr.io/jitsi/jvb',
            subcomponents: [{ '@id': 'pkg:deb/nodejs' }],
          },
        ],
      }),
    );
    expect(
      notAffectedFor(d, 'ghcr.io/jitsi/jvb:x@sha256:abc', finding),
    ).not.toBeNull();
    expect(
      notAffectedFor(d, 'ghcr.io/jitsi/jvb:x@sha256:def', finding),
    ).toBeNull();
  });
});

describe('validateVex', () => {
  it.each([
    ['another context', { '@context': 'x', statements: [] }],
    [
      'an affected status',
      {
        '@context': OPENVEX_CONTEXT,
        statements: [statement({ status: 'affected' })],
      },
    ],
    [
      'an unknown justification',
      {
        '@context': OPENVEX_CONTEXT,
        statements: [statement({ justification: 'trust me' })],
      },
    ],
    [
      'no reason',
      {
        '@context': OPENVEX_CONTEXT,
        statements: [statement({ impact_statement: ' ' })],
      },
    ],
    [
      'a product that is not an image',
      {
        '@context': OPENVEX_CONTEXT,
        statements: [
          statement({
            products: [
              { '@id': 'pkg:npm/x', subcomponents: [{ '@id': 'pkg:npm/y' }] },
            ],
          }),
        ],
      },
    ],
    [
      'a product without a package',
      {
        '@context': OPENVEX_CONTEXT,
        statements: [
          statement({
            products: [{ '@id': 'pkg:oci/x?repository_url=ghcr.io/a/x' }],
          }),
        ],
      },
    ],
  ])('refuses %s', (_label, body) => {
    expect(() => validateVex(body)).toThrow();
  });

  describe("Flui's own file", () => {
    const file = validateVex(
      JSON.parse(
        fs.readFileSync(
          path.resolve(
            __dirname,
            '../../../security/not-affected.openvex.json',
          ),
          'utf8',
        ),
      ),
    ) as VexDocument;

    it("clears Zitadel v4's pseudo-version match", () => {
      expect(
        notAffectedFor(file, 'ghcr.io/zitadel/zitadel:v4.21.0@sha256:abc', {
          id: 'GHSA-f3gh-529w-v32x',
          package: 'github.com/zitadel/zitadel',
          installed: 'v1.80.0-v2.20.0.20261201085050-09bc53d6b7ff',
        }),
      ).not.toBeNull();
    });

    it("clears the Brotli match on the Node 26.14.0 of Jitsi's stable-11509-2 only", () => {
      const nodejs = {
        id: 'CVE-2026-111497',
        package: 'nodejs',
        installed: '26.14.0-1nodesource1',
      };
      expect(
        notAffectedFor(file, 'ghcr.io/jitsi/jvb:stable-11509-2', nodejs),
      ).not.toBeNull();
      expect(
        notAffectedFor(file, 'ghcr.io/jitsi/jicofo:stable-11509-2', nodejs),
      ).not.toBeNull();
      expect(
        notAffectedFor(file, 'ghcr.io/jitsi/jvb:stable-11509-1', nodejs),
      ).toBeNull();
      expect(
        notAffectedFor(file, 'ghcr.io/open-webui/open-webui:v0.13.5', {
          id: 'CVE-2026-111497',
          package: 'node',
          installed: '24.15.0',
        }),
      ).toBeNull();
    });
  });
});
