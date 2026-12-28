import { previewSecretNames } from '../../flui-registry/registry-image';
import { PREVIEW_WORKFLOW_PREFIX } from '../../repositories/utils/preview-workflow-prefix';

/** The dot is in no slug, so this is never the file of another application. */
export function forkWorkflowFileName(slug: string): string {
  return `${PREVIEW_WORKFLOW_PREFIX}${slug}.forks.yml`;
}

/** What the build leaves behind. Whoever wrote the pull request decides all that is in it. */
export const FORK_ARTIFACT = 'flui-image';

const GIB = 1024 ** 3;
export const MOST_ARCHIVE_BYTES = GIB;
/** Of all the files of an image, once unpacked on a server. */
export const MOST_IMAGE_BYTES = 3 * GIB;
const MOST_FILES = 1_000_000;

/**
 * Never the commit alone: the same one may be on a branch of the repository,
 * whose image goes by the commit.
 */
export const forkImageTag = (
  pullRequest: number | string,
  commit: string,
): string => `fork-${pullRequest}-${commit}`;

/**
 * Takes the layers out of what the fork left and writes an archive of our own
 * around them, so whoever publishes it reads no name or list of theirs. The
 * layers are walked entry by entry and refused at the first thing two programs
 * could read differently: without those, and without files said to be larger
 * than they are, an image unpacks to no more than its layers weigh.
 */
export const CHECK_FORK_IMAGE = `import io, json, os, re, sys, tarfile, zipfile

ARCHIVE, IMAGE = os.environ["ARCHIVE"], os.environ["IMAGE"]
MOST, MOST_FILES = int(os.environ["MOST_BYTES"]), int(os.environ["MOST_FILES"])
TAKEN = IMAGE + ".taken"
PACKED = (b"\\x1f\\x8b", b"BZh", b"\\xfd7zXZ", b"\\x28\\xb5\\x2f\\xfd", b"\\x04\\x22\\x4d\\x18", b"PK")


def refuse(why):
    print("::error::" + why)
    sys.exit(1)


def take_out():
    with zipfile.ZipFile(ARCHIVE) as archive:
        entries = archive.infolist()
        if len(entries) != 1:
            refuse("The artifact is not one file.")
        if entries[0].compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            refuse("The artifact is packed in another way than GitHub does.")
        written = 0
        with archive.open(entries[0]) as source, open(TAKEN, "wb") as target:
            while chunk := source.read(1 << 20):
                written += len(chunk)
                if written > MOST:
                    refuse("The image is too large.")
                target.write(chunk)


def number(field):
    digits = field.strip(b" \\0")
    if not re.fullmatch(rb"[0-7]*", digits):
        refuse("The image has a file whose size cannot be told.")
    return int(digits or b"0", 8)


def walk(data, at, end):
    while at < end:
        data.seek(at)
        head = data.read(512)
        if not head.strip(b"\\0"):
            data.seek(at)
            while at < end:
                chunk = data.read(min(end - at, 1 << 20))
                if not chunk or chunk.strip(b"\\0"):
                    refuse("The image is broken: something follows its end.")
                at += len(chunk)
            return
        if len(head) < 512 or sum(head[:148]) + 256 + sum(head[156:]) != number(head[148:156]):
            refuse("The image is broken.")
        kind, size, body = head[156:157], number(head[124:136]), at + 512
        if kind not in (b"0", b"1", b"2", b"3", b"4", b"5", b"6", b"7", b"x", b"L", b"K"):
            refuse("The image holds something that programs read in different ways.")
        if size and kind in b"123456":
            refuse("The image has a file that is larger than what it holds.")
        at = body + (size + 511) // 512 * 512
        if at > end:
            refuse("The image is broken.")
        if kind == b"x":
            if size > 4 << 20:
                refuse("The image is broken.")
            more = data.read(size)
            if b" size=" in more or b"GNU.sparse" in more:
                refuse("The image has a file that is larger than what it holds.")
        yield head, kind, body, size


def parts_of(data):
    parts = {}
    for head, kind, body, size in walk(data, 0, os.path.getsize(TAKEN)):
        if kind not in b"07":
            continue
        name = head[:100].split(b"\\0")[0].decode()
        if name in parts:
            refuse("The image names a file twice.")
        parts[name] = (body, size)
    return parts


def text(data, part):
    at, size = part
    if size > 4 << 20:
        refuse("The description of the image is too large.")
    data.seek(at)
    return data.read(size)


def rewrite():
    with open(TAKEN, "rb") as data, tarfile.open(IMAGE, "w", format=tarfile.USTAR_FORMAT) as image:
        parts = parts_of(data)
        described = json.loads(text(data, parts["manifest.json"]))
        if len(described) != 1:
            refuse("The artifact is not one image.")
        config, layers = text(data, parts[described[0]["Config"]]), described[0]["Layers"]
        if sum(parts[name][1] for name in layers) > MOST:
            refuse("The image is too large once unpacked.")

        def add(name, size, source):
            entry = tarfile.TarInfo(name)
            entry.size = size
            image.addfile(entry, source)

        files, ours = 0, {}
        for name in layers:
            if name in ours:
                continue
            at, size = parts[name]
            data.seek(at)
            start = data.read(min(size, 8))
            if start.startswith(PACKED) or start[1:4] == b"\\x2a\\x4d\\x18":
                refuse("The image has a compressed layer.")
            for _ in walk(data, at, at + size):
                files += 1
                if files > MOST_FILES:
                    refuse("The image has too many files.")
            ours[name] = "%d.tar" % len(ours)
            data.seek(at)
            add(ours[name], size, data)
        add("config.json", len(config), io.BytesIO(config))
        manifest = [{"Config": "config.json", "RepoTags": None, "Layers": [ours[name] for name in layers]}]
        written = json.dumps(manifest).encode()
        add("manifest.json", len(written), io.BytesIO(written))


try:
    take_out()
    rewrite()
    os.remove(TAKEN)
except Exception:
    refuse("The artifact is not an image Flui can read.")
`;

export interface ForkWorkflowParams {
  appSlug: string;
  /** What GitHub calls the repository whatever its name becomes. */
  repositoryId: string;
  imageName: string;
  registryHost: string;
  dockerfile: string;
  context: string;
  buildArgs?: Record<string, string>;
}

const text = (value: string) => JSON.stringify(value);
const indented = (value: string, by: string) =>
  value
    .trimEnd()
    .split('\n')
    .map((line) => (line ? by + line : line))
    .join('\n');

/**
 * Builds pull requests of other repositories, in two halves that share nothing
 * but a file. The first runs their code, and may be rewritten by them: GitHub
 * gives it a token that only reads, and no secret. The second runs only as it
 * is on the default branch, when Flui asks, and has the login of the registry:
 * it takes the file as data. Neither uses a cache, which the first could poison.
 */
export function forkWorkflow(p: ForkWorkflowParams): string {
  const { username, password } = previewSecretNames(p.appSlug);
  const args = Object.entries(p.buildArgs ?? {});
  const buildArgs = args.length
    ? `\n          build-args: |\n${args.map(([k, v]) => `            ${k}=${v}`).join('\n')}`
    : '';
  return `name: Flui Preview of forks (${p.appSlug})

run-name: Flui preview \${{ inputs.request || github.event.pull_request.head.sha }}

on:
  pull_request:
    types: [opened, synchronize, reopened]
  workflow_dispatch:
    inputs:
      commit:
        description: The commit it was built from
        required: true
        type: string
      pull_request:
        description: The number of the pull request it belongs to
        required: true
        type: string
      artifact:
        description: What GitHub calls the file it left
        required: true
        type: string
      request:
        description: What Flui calls this build
        required: true
        type: string

permissions: {}

concurrency:
  group: flui-preview-forks-${p.appSlug}-\${{ inputs.request || github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  build:
    if: \${{ github.event_name == 'pull_request' && github.repository_id == '${p.repositoryId}' && github.event.pull_request.head.repo.id != github.event.pull_request.base.repo.id }}
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: read

    steps:
      - name: Checkout
        uses: actions/checkout@v4
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          persist-credentials: false

      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3

      - name: Build
        uses: docker/build-push-action@v5
        with:
          context: ${text(p.context)}
          file: ${text(p.dockerfile)}
          platforms: linux/amd64
          provenance: false
          outputs: type=docker,dest=\${{ runner.temp }}/image.tar,compression=uncompressed,force-compression=true${buildArgs}

      - name: Leave the image for Flui
        uses: actions/upload-artifact@v4
        with:
          name: ${FORK_ARTIFACT}
          path: \${{ runner.temp }}/image.tar
          if-no-files-found: error
          compression-level: 1
          retention-days: 1

  publish:
    if: \${{ github.event_name == 'workflow_dispatch' && github.repository_id == '${p.repositoryId}' }}
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      actions: read

    steps:
      - name: Check what to publish
        env:
          COMMIT: \${{ inputs.commit }}
          PULL_REQUEST: \${{ inputs.pull_request }}
          ARTIFACT: \${{ inputs.artifact }}
        run: |
          if ! [[ "$COMMIT" =~ ^[0-9a-f]{40}$ && "$PULL_REQUEST" =~ ^[1-9][0-9]{0,8}$ && "$ARTIFACT" =~ ^[1-9][0-9]{0,18}$ ]]; then
            echo "::error::Only Flui starts this."
            exit 1
          fi

      - name: Download the image
        env:
          GH_TOKEN: \${{ github.token }}
          ARTIFACT: \${{ inputs.artifact }}
          MOST_BYTES: "${MOST_ARCHIVE_BYTES}"
        run: |
          curl --fail --silent --show-error --location --max-filesize "$MOST_BYTES" \\
            -H "Authorization: Bearer $GH_TOKEN" \\
            "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/actions/artifacts/$ARTIFACT/zip" \\
            | head -c "$((MOST_BYTES + 1))" > "$RUNNER_TEMP/artifact.zip"
          if [ "$(stat -c %s "$RUNNER_TEMP/artifact.zip")" -gt "$MOST_BYTES" ]; then
            echo "::error::The image is too large."
            exit 1
          fi

      - name: Check the image without running it
        shell: python3 -I {0}
        env:
          ARCHIVE: \${{ runner.temp }}/artifact.zip
          IMAGE: \${{ runner.temp }}/image.tar
          MOST_BYTES: "${MOST_IMAGE_BYTES}"
          MOST_FILES: "${MOST_FILES}"
        run: |
${indented(CHECK_FORK_IMAGE, '          ')}

      - name: Publish the image
        env:
          COMMIT: \${{ inputs.commit }}
          PULL_REQUEST: \${{ inputs.pull_request }}
          REGISTRY: ${text(p.registryHost)}
          IMAGE_NAME: ${text(p.imageName)}
          USERNAME: \${{ secrets.${username} }}
          PASSWORD: \${{ secrets.${password} }}
          REGISTRY_AUTH_FILE: \${{ runner.temp }}/auth.json
        run: |
          rm "$RUNNER_TEMP/artifact.zip"
          printf '%s' "$PASSWORD" | skopeo login "$REGISTRY" --username "$USERNAME" --password-stdin
          skopeo --insecure-policy copy --quiet "docker-archive:$RUNNER_TEMP/image.tar" "docker://$IMAGE_NAME:${forkImageTag('$PULL_REQUEST', '$COMMIT')}"
          rm -f "$REGISTRY_AUTH_FILE"
`;
}
