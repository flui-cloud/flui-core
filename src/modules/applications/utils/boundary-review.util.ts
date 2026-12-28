import type { ApplicationEntity } from '../entities/application.entity';
import { ApplicationCategory } from '../enums/application-category.enum';
import { CATALOG_INSTALL_LABEL } from '../services/application-grouping.core';
import { isPlatformLabel } from './platform-keys.util';
import { secretReferenceProblems } from './secret-reference.policy';

type ReviewedApp = Pick<
  ApplicationEntity,
  | 'id'
  | 'slug'
  | 'category'
  | 'userId'
  | 'projectId'
  | 'clusterId'
  | 'k8sNamespace'
  | 'env'
  | 'companions'
  | 'labels'
  | 'metadata'
>;

interface Finding {
  id: string;
  slug: string;
  problems: string[];
}

export interface BoundaryReview {
  foreignSecrets: Finding[];
  reservedLabels: Finding[];
}

const ATTACHMENT_LABELS = new Set([
  'flui.cloud/attached-to',
  'flui.cloud/attached-as',
]);

function labelProblems(app: ReviewedApp): string[] {
  const labels = app.labels ?? {};
  const labelled = labels[CATALOG_INSTALL_LABEL];
  const recorded = app.metadata?.catalogInstallId;
  const problems: string[] = [];
  if (labelled && !recorded) {
    problems.push('its label names an install its record does not');
  } else if (recorded && !labelled) {
    problems.push('its record names an install its label does not');
  } else if (labelled && labelled !== recorded) {
    problems.push('its label and its record name two different installs');
  }
  for (const key of Object.keys(labels).filter(isPlatformLabel)) {
    if (!key.startsWith('flui.cloud/') || key === 'flui.cloud/app-kind') {
      problems.push(`label ${key} replaces the one Flui writes`);
    } else if (!labelled && !recorded && !ATTACHMENT_LABELS.has(key)) {
      problems.push(`label ${key} is set on an app no install created`);
    }
  }
  return problems;
}

/**
 * What was stored before Flui checked it, for a person to look at: names only,
 * never values.
 */
export function reviewBoundaries(apps: ReviewedApp[]): BoundaryReview {
  const own = apps.filter((a) => a.category !== ApplicationCategory.SYSTEM);
  const list = (problemsOf: (app: ReviewedApp) => string[]): Finding[] =>
    own
      .map((app) => ({ id: app.id, slug: app.slug, problems: problemsOf(app) }))
      .filter((f) => f.problems.length > 0);

  return {
    foreignSecrets: list((app) =>
      secretReferenceProblems(
        app,
        own.filter((n) => n !== app && n.clusterId === app.clusterId),
      ),
    ),
    reservedLabels: list(labelProblems),
  };
}
