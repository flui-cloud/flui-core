import { load } from 'js-yaml';
import {
  WorkspaceSpec,
  buildFluiDoor,
  buildWorkspaceBase,
  buildWorkspaceMachine,
  workspaceNamespace,
} from './workspace-manifests';

jest.mock('@kubernetes/client-node', () => ({}));

const ID = '7751f9a9-b686-4adf-a01a-ac31af6f9d66';
const spec: WorkspaceSpec = {
  id: ID,
  namespace: workspaceNamespace(ID),
  uid: 200_001,
  size: 'small',
  filesGb: 10,
  homeGb: 10,
  image: 'x@sha256:1',
  generation: 3,
};

/* eslint-disable @typescript-eslint/no-explicit-any */
const base = () => buildWorkspaceBase(spec).map((text) => load(text) as any);
const policies = () => base().filter((d) => d.kind === 'NetworkPolicy');

describe('what a Workspace is made of', () => {
  it('has a namespace of its own that refuses anything privileged', () => {
    const namespace = base().find((d) => d.kind === 'Namespace');
    expect(namespace.metadata.name).toMatch(/^flui-ws-[0-9a-f]{20}$/);
    expect(
      namespace.metadata.labels['pod-security.kubernetes.io/enforce'],
    ).toBe('restricted');
  });

  it('is entered from nowhere, and leaves only to ask for names', () => {
    const isolation = policies().find(
      (d) => d.metadata.name === 'workspace-isolation',
    );
    expect(isolation.spec).toMatchObject({
      podSelector: {},
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
    });
    expect(isolation.spec.egress).toHaveLength(1);
    expect(
      isolation.spec.egress[0].ports.map((p: { port: number }) => p.port),
    ).toEqual([53, 53]);
  });

  it('opens every address only to the program that makes the backup, never to the machine', () => {
    const wide = policies().filter((d) =>
      d.spec.egress.some((rule: object) => !Object.keys(rule).length),
    );
    expect(wide).toHaveLength(1);
    const [[label, value]] = Object.entries(
      wide[0].spec.podSelector.matchLabels,
    );
    const machine = load(buildWorkspaceMachine(spec, 1)) as any;
    expect(machine.spec.template.metadata.labels[label]).toBeUndefined();
    expect(value).toBe('true');
  });

  it('reaches Flui on one port, and no address at all when none is known', () => {
    const door = load(buildFluiDoor(ID, 'n', ['203.0.113.7'])) as any;
    expect(door.spec.egress).toEqual([
      {
        to: [{ ipBlock: { cidr: '203.0.113.7/32' } }],
        ports: [{ protocol: 'TCP', port: 443 }],
      },
    ]);
    expect((load(buildFluiDoor(ID, 'n', [])) as any).spec.egress).toEqual([]);
  });

  it('runs without any privilege, token or writable system', () => {
    const pod = (load(buildWorkspaceMachine(spec, 1)) as any).spec.template
      .spec;
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.securityContext).toMatchObject({
      runAsNonRoot: true,
      runAsUser: 200_001,
      seccompProfile: { type: 'RuntimeDefault' },
    });
    expect(pod.containers).toHaveLength(1);
    for (const container of [...pod.initContainers, ...pod.containers]) {
      expect(container.securityContext).toEqual({
        allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true,
        capabilities: { drop: ['ALL'] },
      });
    }
    expect(pod.hostNetwork ?? pod.hostPID ?? pod.hostIPC).toBeUndefined();
    for (const volume of pod.volumes) {
      expect(volume.hostPath).toBeUndefined();
      expect(volume.secret).toBeUndefined();
    }
  });

  it('has a /tmp of its own that programs trust', () => {
    const { initContainers, containers } = (
      load(buildWorkspaceMachine(spec, 1)) as any
    ).spec.template.spec;
    expect(initContainers[0].command[2]).toContain('chmod 1777 /scratch/tmp');
    expect(containers[0].volumeMounts).toContainEqual({
      name: 'tmp',
      mountPath: '/tmp',
      subPath: 'tmp',
    });
  });

  it('is held to the servers with room for it, any one of them', () => {
    const podOn = (servers?: string[]) =>
      (load(buildWorkspaceMachine(spec, 1, servers)) as any).spec.template.spec;
    const terms = podOn(['a', 'b']).affinity.nodeAffinity
      .requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
    expect(terms.map((t: any) => t.matchFields[0].values)).toEqual([
      ['a'],
      ['b'],
    ]);
    expect(podOn().affinity).toBeUndefined();
  });

  it('reserves almost no memory, so it is the first to go when a server runs short', () => {
    const { resources } = (load(buildWorkspaceMachine(spec, 1)) as any).spec
      .template.spec.containers[0];
    expect(resources.requests.memory).toBe('1Mi');
  });

  it('gives way to applications and pushes nothing out', () => {
    const priority = base().find((d) => d.kind === 'PriorityClass');
    expect(priority.value).toBeLessThan(0);
    expect(priority.preemptionPolicy).toBe('Never');
  });
});
