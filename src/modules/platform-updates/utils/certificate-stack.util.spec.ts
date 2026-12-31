import {
  RunningPart,
  STACK_EXIT_MARKER,
  describeChange,
  logTail,
  stackChanges,
  stackExitCode,
  stackJobManifest,
  stackPayload,
  stackTargets,
  unavailableParts,
} from './certificate-stack.util';

const D = (c: string) => `sha256:${c.repeat(64)}`;

const MODULE = [
  `        -e 's#quay.io/jetstack/cert-manager-controller:v1.21.3#&@${D('a')}#' \\`,
  `        -e 's#quay.io/jetstack/cert-manager-cainjector:v1.21.3#&@${D('b')}#' \\`,
  `        -e 's#quay.io/jetstack/cert-manager-webhook:v1.21.3#&@${D('c')}#' \\`,
  `        -e 's#quay.io/jetstack/cert-manager-acmesolver:v1.21.3#&@${D('d')}#' \\`,
  `            -e "s#quay.io/jetstack/cert-manager-controller:\${version}#&@\${controller}#" \\`,
  `    HETZNER_WEBHOOK_IMAGE="\${HETZNER_WEBHOOK_IMAGE:-docker.io/hetzner/cert-manager-webhook-hetzner:v0.9.1@${D('e')}}"`,
  `    SCALEWAY_WEBHOOK_IMAGE="\${SCALEWAY_WEBHOOK_IMAGE:-docker.io/scaleway/cert-manager-webhook-scaleway:v0.1.3@${D('f')}}"`,
].join('\n');

const targets = stackTargets(MODULE);

function running(
  over: Record<string, string | null> = {},
  available = true,
): Map<string, RunningPart | null> {
  const images: Record<string, string | null> = {
    'cert-manager': `quay.io/jetstack/cert-manager-controller:v1.21.3@${D('a')}`,
    'cert-manager-cainjector': `quay.io/jetstack/cert-manager-cainjector:v1.21.3@${D('b')}`,
    'cert-manager-webhook': `quay.io/jetstack/cert-manager-webhook:v1.21.3@${D('c')}`,
    'cert-manager-webhook-hetzner': `docker.io/hetzner/cert-manager-webhook-hetzner:v0.9.1@${D('e')}`,
    'scaleway-certmanager-webhook': `docker.io/scaleway/cert-manager-webhook-scaleway:v0.1.3@${D('f')}`,
    ...over,
  };
  return new Map(
    Object.entries(images).map(([k, image]) => [
      k,
      image === null ? null : { image, available },
    ]),
  );
}

describe('stackTargets', () => {
  it('reads the image each part should run from the pins of the release, not those of the way through', () => {
    expect([...targets.entries()]).toEqual([
      [
        'cert-manager',
        `quay.io/jetstack/cert-manager-controller:v1.21.3@${D('a')}`,
      ],
      [
        'cert-manager-cainjector',
        `quay.io/jetstack/cert-manager-cainjector:v1.21.3@${D('b')}`,
      ],
      [
        'cert-manager-webhook',
        `quay.io/jetstack/cert-manager-webhook:v1.21.3@${D('c')}`,
      ],
      [
        'cert-manager-webhook-hetzner',
        `docker.io/hetzner/cert-manager-webhook-hetzner:v0.9.1@${D('e')}`,
      ],
      [
        'scaleway-certmanager-webhook',
        `docker.io/scaleway/cert-manager-webhook-scaleway:v0.1.3@${D('f')}`,
      ],
    ]);
  });
});

describe('stackChanges', () => {
  it('has nothing to move on a cluster built from the release', () => {
    expect(stackChanges(running(), targets)).toEqual([]);
  });

  it('moves an older version, installs a missing webhook and pins a tag that runs without its digest', () => {
    const changes = stackChanges(
      running({
        'cert-manager': 'quay.io/jetstack/cert-manager-controller:v1.17.1',
        'cert-manager-webhook-hetzner': null,
        'scaleway-certmanager-webhook':
          'scaleway/cert-manager-webhook-scaleway:v0.1.3',
      }),
      targets,
    );
    expect(changes.map(describeChange)).toEqual([
      'cert-manager v1.17.1 → v1.21.3',
      'Hetzner DNS webhook: installs v0.9.1',
      'Scaleway DNS webhook v0.1.3: pinned by digest',
    ]);
  });

  it('reads an image named without its registry as the same repository', () => {
    expect(
      stackChanges(
        running({
          'scaleway-certmanager-webhook': `scaleway/cert-manager-webhook-scaleway:v0.1.3@${D('f')}`,
        }),
        targets,
      ),
    ).toEqual([]);
  });

  it('leaves a newer version alone, since the module never downgrades', () => {
    expect(
      stackChanges(
        running({
          'cert-manager': 'quay.io/jetstack/cert-manager-controller:v1.22.0',
        }),
        targets,
      ),
    ).toEqual([]);
  });

  it('moves a part whose image is on another digest of the same tag', () => {
    const changes = stackChanges(
      running({
        'cert-manager-webhook': `quay.io/jetstack/cert-manager-webhook:v1.21.3@${D('9')}`,
      }),
      targets,
    );
    expect(changes.map((c) => c.deployment)).toEqual(['cert-manager-webhook']);
  });
});

describe('unavailableParts', () => {
  it('names the parts that run but are not available', () => {
    expect(unavailableParts(running({}, false), targets)).toHaveLength(5);
    expect(unavailableParts(running(), targets)).toEqual([]);
  });
});

describe('the DNS webhook of Flui', () => {
  const FLUI = 'flui-certificate-webhook';
  const REPOSITORY = 'ghcr.io/flui-cloud/certificate-webhook';
  const withFlui = stackTargets(
    `${MODULE}\n        -e 's#${REPOSITORY}:0.3.0#&@${D('7')}#' \\`,
  );

  it('is part of the release', () => {
    expect(withFlui.get(FLUI)).toBe(`${REPOSITORY}:0.3.0@${D('7')}`);
  });

  it('is neither added to a cluster without it nor missed there', () => {
    for (const cluster of [running(), running({ [FLUI]: null })]) {
      expect(stackChanges(cluster, withFlui)).toEqual([]);
      expect(unavailableParts(cluster, withFlui)).toEqual([]);
    }
  });

  it('is brought to the release where it is, and has to answer', () => {
    const old = running({ [FLUI]: `${REPOSITORY}:0.2.0@${D('6')}` });
    expect(stackChanges(old, withFlui).map(describeChange)).toEqual([
      'Flui DNS webhook 0.2.0 → 0.3.0',
    ]);
    const down = running({}, true).set(FLUI, {
      image: `${REPOSITORY}:0.3.0@${D('7')}`,
      available: false,
    });
    expect(stackChanges(down, withFlui)).toEqual([]);
    expect(unavailableParts(down, withFlui)).toEqual(['Flui DNS webhook']);
  });
});

describe('stackExitCode and logTail', () => {
  it('reads the status the module printed last, and the lines before it', () => {
    const logs = `LOG a\nWARNING: helm failed\n${STACK_EXIT_MARKER} 1\n`;
    expect(stackExitCode(logs)).toBe(1);
    expect(logTail(logs)).toBe('LOG a · WARNING: helm failed');
  });

  it('says nothing about a module that never got to the end', () => {
    expect(stackExitCode('LOG a\n')).toBeNull();
  });
});

describe('stackJobManifest', () => {
  it('runs on the master in the host namespaces, with the modules as an argument, not on stdin', () => {
    const job = JSON.parse(
      stackJobManifest('flui-certificates-x', 'flui-local-storage', 'master-1'),
    );
    const pod = job.spec.template.spec;
    expect(pod.hostPID).toBe(true);
    expect(pod.nodeSelector).toEqual({ 'kubernetes.io/hostname': 'master-1' });
    expect(pod.containers[0].securityContext).toEqual({ privileged: true });
    expect(pod.volumes).toEqual([
      { name: 'payload', configMap: { name: 'flui-certificates-x' } },
    ]);
    const script = pod.containers[0].command[2];
    expect(script).toContain('nsenter -t 1 -m -n -- /bin/bash -c "$SCRIPT"');
    expect(script).toContain(
      'cat /payload/1-verified-download.sh /payload/2-cert-manager.sh /payload/3-run.sh',
    );
    expect(job.spec.backoffLimit).toBe(0);
  });

  it('carries the helpers first, the module next and the call last', () => {
    const payload = stackPayload('helpers', 'module');
    expect(Object.keys(payload).sort((a, b) => a.localeCompare(b))).toEqual([
      '1-verified-download.sh',
      '2-cert-manager.sh',
      '3-run.sh',
    ]);
    expect(payload['3-run.sh']).toContain('install_certificate_stack');
    expect(payload['3-run.sh']).toContain(`echo "${STACK_EXIT_MARKER} $?"`);
  });
});
