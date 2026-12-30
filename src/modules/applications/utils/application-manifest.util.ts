import { BadRequestException } from '@nestjs/common';
import * as yaml from 'js-yaml';
import { validate, type FluiValidationWarning } from '@flui-cloud/spec';
import { readUntrustedYaml } from '../../../common/utils/untrusted-yaml.util';
import { ApplicationManifest } from '../interfaces/application-manifest.interface';
import { INIT_NOT_RUN, takeInit } from './application-init.util';

export interface ApplicationManifestResult {
  manifest: ApplicationManifest;
  /**
   * Non-fatal advisories: fields the spec accepts but the runtime does not yet
   * apply (`x-flui-status: planned`). Surfaced to the user; never block a deploy.
   */
  warnings: FluiValidationWarning[];
}

/**
 * Parses and validates a raw flui.yaml manifest (kind: Application) against the
 * published `@flui-cloud/spec` schema — the single source of truth shared by the
 * source-deploy pipeline and the repository manifest lookup.
 *
 * @throws BadRequestException when the YAML is invalid or violates the schema
 * (all schema errors are reported at once).
 */
export function validateApplicationManifest(
  raw: string,
): ApplicationManifestResult {
  let parsed: unknown;
  try {
    parsed = readUntrustedYaml(raw);
  } catch (err) {
    throw new BadRequestException(`Invalid YAML: ${err.message}`);
  }

  const { rest, init, errors } = takeInit(parsed);
  const result = validate(rest);
  if (!result.valid || errors.length) {
    throw new BadRequestException(
      [...result.errors.map((e) => `${e.path}: ${e.message}`), ...errors].join(
        '; ',
      ),
    );
  }
  if (result.manifest.kind !== 'Application') {
    throw new BadRequestException(
      `Expected kind: Application, got: ${result.manifest.kind}`,
    );
  }

  if (!init) return { manifest: result.manifest, warnings: result.warnings };
  return {
    manifest: { ...result.manifest, init },
    warnings: [...result.warnings, INIT_NOT_RUN],
  };
}

/**
 * Throwing convenience for call sites that only need the manifest and do not
 * surface warnings.
 */
export function parseApplicationManifest(raw: string): ApplicationManifest {
  return validateApplicationManifest(raw).manifest;
}

/**
 * Renders a manifest back to YAML — used to hand back the *effective* manifest
 * (branch environment and install overrides applied) so an operator can read,
 * download or commit exactly what was deployed.
 */
export function serializeApplicationManifest(
  manifest: ApplicationManifest,
): string {
  return yaml.dump(manifest, { lineWidth: 120, noRefs: true, sortKeys: false });
}
