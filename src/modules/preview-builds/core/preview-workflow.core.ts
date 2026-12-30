import { createHmac, timingSafeEqual } from 'node:crypto';
import { previewSecretNames } from '../../flui-registry/registry-image';
import { PREVIEW_WORKFLOW_PREFIX } from '../../repositories/utils/preview-workflow-prefix';

/**
 * Never `flui…`: that is how Flui recognises the workflow whose builds it
 * releases, in this version and in every one before it.
 */
export function previewWorkflowFileName(slug: string): string {
  return `${PREVIEW_WORKFLOW_PREFIX}${slug}.yml`;
}

export function previewKeySecretName(slug: string): string {
  return `FLUI_PREVIEW_KEY_${slug.toUpperCase().replaceAll('-', '_')}`;
}

/** How a build Flui asked for is found among the runs of GitHub. */
export function previewRunTitle(buildId: string): string {
  return `Flui preview ${buildId}`;
}

/**
 * On GitHub, beside the package of the releases and never under it: Flui takes
 * a longer name under that one for an application of a monorepo. It carries the
 * application, or two of the same folder would push over each other.
 */
export function previewPackageOf(
  repoName: string,
  applicationId: string,
): string {
  const name = repoName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 100)
    .replace(/^-|-$/g, '');
  return `${name || 'app'}${packageSuffix(applicationId)}`;
}

export function isPreviewPackageOf(
  packageName: string,
  applicationId: string,
): boolean {
  return (
    !packageName.includes('/') &&
    packageName.endsWith(packageSuffix(applicationId))
  );
}

/** Whether an image was built for a preview, of whichever application, and pushed to GitHub. */
export function isPreviewPackageImage(imageRef: string): boolean {
  return /-flui-previews-[0-9a-f]{32}[:@][^/]+$/.test(imageRef);
}

const packageSuffix = (applicationId: string) =>
  `-flui-previews-${applicationId.replaceAll('-', '')}`;

export interface PreviewWorkflowParams {
  appSlug: string;
  applicationId: string;
  stackId: string;
  /** What GitHub calls the repository whatever its name becomes. */
  repositoryId: string;
  reportUrl: string;
  imageName: string;
  /** Null: the image goes to GitHub, with the token GitHub gives the run. */
  registryHost: string | null;
  dockerfile: string;
  context: string;
  subPath?: string;
  buildArgs?: Record<string, string>;
  /** Builds every pull request of the repository as it is opened and pushed to. */
  automatic: boolean;
  /** Without it Flui finds out by asking GitHub. */
  reports: boolean;
}

const text = (value: string) => JSON.stringify(value);

function pullRequestTrigger(p: PreviewWorkflowParams): string {
  if (!p.automatic) return '';
  const inside = p.dockerfile.startsWith(`${p.subPath}/`);
  const paths = p.subPath
    ? `\n    paths:${[`${p.subPath}/**`, ...(inside ? [] : [p.dockerfile])]
        .map((path) => `\n      - ${text(path)}`)
        .join('')}`
    : '';
  return `
  pull_request:
    types: [opened, synchronize, reopened]${paths}`;
}

function loginStep(p: PreviewWorkflowParams): string {
  if (!p.registryHost) {
    return `
      - name: Log in to GitHub Container Registry
        uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: \${{ github.actor }}
          password: \${{ secrets.GITHUB_TOKEN }}`;
  }
  const { username, password } = previewSecretNames(p.appSlug);
  return `
      - name: Log in to the Flui registry
        uses: docker/login-action@v3
        with:
          registry: ${text(p.registryHost)}
          username: \${{ secrets.${username} }}
          password: \${{ secrets.${password} }}`;
}

function buildArgsBlock(args: Record<string, string> = {}): string {
  const lines = Object.entries(args).map(([k, v]) => `            ${k}=${v}`);
  return lines.length ? `\n          build-args: |\n${lines.join('\n')}` : '';
}

function reportStep(p: PreviewWorkflowParams): string {
  if (!p.reports) return '';
  const secret = previewKeySecretName(p.appSlug);
  return `

      - name: Tell Flui
        if: \${{ !cancelled() && steps.source.outcome == 'success' }}
        continue-on-error: true
        env:
          FLUI_PREVIEW_KEY: \${{ secrets.${secret} }}
          REPORT_URL: ${text(p.reportUrl)}
          COMMIT: \${{ steps.source.outputs.commit }}
          PULL_REQUEST: \${{ steps.source.outputs.pull_request }}
          DIGEST: \${{ steps.build.outputs.digest }}
          OUTCOME: \${{ job.status }}
          EVENT: \${{ github.event_name }}
          RUN_ID: \${{ github.run_id }}
        run: |
          if [ -z "$FLUI_PREVIEW_KEY" ]; then
            echo "::error::${secret} is not set on this repository. Set up the previews again from Flui to restore it."
            exit 1
          fi
          if [ "$OUTCOME" = "success" ]; then STATUS=success; else STATUS=failed; fi
          REPORT="$FLUI_APP_ID/$FLUI_STACK_ID/$EVENT/$PULL_REQUEST/$COMMIT/$RUN_ID/$STATUS/$DIGEST"
          TOKEN=$(printf '%s' "$REPORT" | openssl dgst -sha256 -hmac "$FLUI_PREVIEW_KEY" -r | cut -d ' ' -f 1)
          PAYLOAD=$(printf '{"appId":"%s","event":"%s","pullRequest":"%s","commitSha":"%s","runId":"%s","status":"%s","imageDigest":"%s"}' \\
            "$FLUI_APP_ID" "$EVENT" "$PULL_REQUEST" "$COMMIT" "$RUN_ID" "$STATUS" "$DIGEST")
          curl --fail -X POST "$REPORT_URL" \\
            -H "Content-Type: application/json" \\
            -H "X-Flui-Token: $TOKEN" \\
            -d "$PAYLOAD"`;
}

/**
 * The workflow that builds what a preview runs. It shares nothing with the one
 * that builds releases: not its trigger, its image, its cache or its secrets.
 * What a person writes in a pull request is never part of it, and what Flui
 * sends is checked before anything is made of it.
 */
export function previewWorkflow(p: PreviewWorkflowParams): string {
  const group = `flui-preview-${p.appSlug}`;
  return `name: Flui Preview (${p.appSlug})

run-name: Flui preview \${{ inputs.request || github.event.pull_request.head.sha }}

on:
  workflow_dispatch:
    inputs:
      commit:
        description: The full commit to build
        required: true
        type: string
      pull_request:
        description: The number of the pull request it belongs to
        required: false
        type: string
      request:
        description: What Flui calls this build
        required: true
        type: string${pullRequestTrigger(p)}

permissions: {}

concurrency:
  group: ${group}-\${{ github.event.pull_request.number || inputs.pull_request || inputs.request }}
  cancel-in-progress: true

env:
  IMAGE_NAME: ${text(p.imageName)}
  FLUI_APP_ID: ${text(p.applicationId)}
  FLUI_STACK_ID: ${text(p.stackId)}

jobs:
  build:
    if: \${{ github.repository_id == '${p.repositoryId}' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.id == github.event.pull_request.base.repo.id) }}
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: read${p.registryHost ? '' : '\n      packages: write'}

    steps:
      - name: Check what to build
        id: source
        env:
          COMMIT: \${{ github.event.pull_request.head.sha || inputs.commit }}
          PULL_REQUEST: \${{ github.event.pull_request.number || inputs.pull_request }}
        run: |
          if ! [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
            echo "::error::A build needs the full commit."
            exit 1
          fi
          if ! [[ "$PULL_REQUEST" =~ ^[0-9]{0,9}$ ]]; then
            echo "::error::A pull request is named by its number."
            exit 1
          fi
          {
            echo "commit=$COMMIT"
            echo "pull_request=$PULL_REQUEST"
            if [ -n "$PULL_REQUEST" ]; then
              echo "cache_from=type=gha,scope=${group}-$PULL_REQUEST"
              echo "cache_to=type=gha,mode=max,scope=${group}-$PULL_REQUEST"
            fi
          } >> "$GITHUB_OUTPUT"

      - name: Checkout
        uses: actions/checkout@v4
        with:
          ref: \${{ steps.source.outputs.commit }}
          persist-credentials: false

      - name: Check that the build stays in the repository
        env:
          CONTEXT: ${text(p.context)}
          DOCKERFILE: ${text(p.dockerfile)}
        run: |
          ROOT=$(realpath "$GITHUB_WORKSPACE")
          for PLACE in "$CONTEXT" "$DOCKERFILE"; do
            case "$(realpath "$ROOT/$PLACE")/" in
              "$ROOT"/*) ;;
              *)
                echo "::error::$PLACE is outside the repository."
                exit 1
                ;;
            esac
          done

      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3
${loginStep(p)}

      - name: Build and push
        id: build
        uses: docker/build-push-action@v5
        with:
          context: ${text(p.context)}
          file: ${text(p.dockerfile)}
          platforms: linux/amd64
          push: true
          provenance: false
          tags: \${{ env.IMAGE_NAME }}:\${{ steps.source.outputs.commit }}
          labels: |
            org.opencontainers.image.source=https://github.com/\${{ github.repository }}
            org.opencontainers.image.revision=\${{ steps.source.outputs.commit }}
          cache-from: \${{ steps.source.outputs.cache_from }}
          cache-to: \${{ steps.source.outputs.cache_to }}${buildArgsBlock(p.buildArgs)}${reportStep(p)}
`;
}

/** What a finished preview build says about itself. */
export interface PreviewReport {
  appId: string;
  event: string;
  /** Empty when it was built for no pull request. */
  pullRequest: string;
  commitSha: string;
  runId: string;
  status: 'success' | 'failed';
  imageDigest: string;
}

/**
 * What a report must be sent with. It is worth that one report: another pull
 * request, stack, commit or outcome needs another one.
 */
export function previewReportToken(
  key: string,
  stackId: string,
  r: PreviewReport,
): string {
  return createHmac('sha256', key)
    .update(
      [
        r.appId,
        stackId,
        r.event,
        r.pullRequest,
        r.commitSha,
        r.runId,
        r.status,
        r.imageDigest,
      ].join('/'),
    )
    .digest('hex');
}

export function isPreviewReportToken(
  presented: string | undefined,
  key: string,
  stackId: string,
  report: PreviewReport,
): boolean {
  const expected = Buffer.from(previewReportToken(key, stackId, report));
  const given = Buffer.from(presented ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export const PROPOSAL_BRANCHES = {
  add: 'flui/preview-workflow',
  remove: 'flui/remove-preview-workflow',
};

export const isProposalTo = (
  what: keyof typeof PROPOSAL_BRANCHES,
  headBranch: string,
): boolean =>
  new RegExp(`^${PROPOSAL_BRANCHES[what]}-[0-9a-f]{7}$`).test(headBranch);

/** A pull request Flui opened about its own workflow. It changes nothing of the application. */
export const isWorkflowProposal = ({
  headBranch,
}: {
  headBranch: string;
}): boolean =>
  isProposalTo('add', headBranch) || isProposalTo('remove', headBranch);
