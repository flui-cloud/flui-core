import { createHash } from 'node:crypto';
import type { V1Job } from '@kubernetes/client-node';
import { DATA_COPY_IMAGE } from '../../../config/platform-images.config';

/** One connection on every link this often. */
export const SAMPLE_EVERY_MS = 2_000;
/** What a measuring program runs for before the page has to ask for more. */
export const TURN_MS = 60_000;
/** What one click lasts: after it nothing is measured until somebody asks again. */
export const LIVE_MS = 10 * 60_000;
export const MAX_PLACES = 6;

export const PROBE_NAMESPACE = 'kube-system';
export const PROBE_LABEL = 'flui.cloud/network-speed';
const CONNECT_TIMEOUT_SECONDS = 1.5;
/** For the program to say its last line before the cluster ends it. */
const LAST_LINE_SECONDS = 5;
const GONE_AFTER_SECONDS = 120;

export interface Place {
  id: string;
  name: string;
  provider: string;
  region: string;
  /** False for a cluster that is stopped, broken or going away. */
  running: boolean;
  /** Where the others reach it, or null when they cannot. */
  address: string | null;
  port: number;
  /** The node that measures from here, or null for whichever has room. */
  node: string | null;
}

export interface Link {
  id: string;
  from: string;
  to: string;
}

export interface LiveSample {
  link: string;
  at: string;
  /** Null when the other side did not answer in time. */
  ms: number | null;
}

export function linkId(from: string, to: string): string {
  return `${from}_${to}`;
}

/** Each place measures the ones after it, so a link is measured from one side only. */
export function linksOf(places: Place[]): Link[] {
  return places.flatMap((from, i) =>
    places
      .slice(i + 1)
      .map((to) => ({ id: linkId(from.id, to.id), from: from.id, to: to.id })),
  );
}

/** The turn under way since the click, or null once the time of that click is over. */
export function turnAt(startedAt: Date, now: number): number | null {
  const elapsed = now - startedAt.getTime();
  if (elapsed < 0 || elapsed >= LIVE_MS) return null;
  return Math.floor(elapsed / TURN_MS);
}

export function turnEnds(startedAt: Date, turn: number): number {
  return startedAt.getTime() + (turn + 1) * TURN_MS;
}

/**
 * The same for every copy of the API, so that asking twice for a turn finds the
 * program already there instead of starting a second one.
 */
export function probeJobName(
  scope: string,
  startedAt: Date,
  turn: number,
  from: string,
): string {
  const digest = createHash('sha256')
    .update(`${scope}|${startedAt.toISOString()}|${turn}|${from}`)
    .digest('hex')
    .slice(0, 20);
  return `flui-network-speed-${digest}`;
}

/**
 * Stops by itself at the end of its turn, whatever happens to whoever started it
 * and however long the places that do not answer take. The very first connection
 * also pays for the program starting, so it is not told.
 */
const PROBE_SCRIPT = `
import json, os, socket, sys, time
targets = json.loads(os.environ["TARGETS"])
every = float(os.environ["EVERY"])
timeout = float(os.environ["TIMEOUT"])
until = time.monotonic() + float(os.environ["FOR"])
for turn in range(-1, int(os.environ["ROUNDS"])):
    began = time.monotonic()
    for t in targets:
        if time.monotonic() >= until:
            sys.exit()
        start = time.perf_counter()
        try:
            socket.create_connection((t["address"], t["port"]), timeout).close()
            ms = round((time.perf_counter() - start) * 1000, 2)
        except OSError:
            ms = None
        if turn >= 0:
            print(json.dumps({"link": t["link"], "ms": ms}), flush=True)
    if turn >= 0:
        time.sleep(max(0, every - (time.monotonic() - began)))
`.trim();

export interface ProbeTarget {
  link: string;
  address: string;
  port: number;
}

/** How long to measure for: whichever comes first. */
export interface ProbeSpan {
  rounds: number;
  /** Milliseconds since 1970. */
  until: number;
}

export function turnSpan(
  startedAt: Date,
  turn: number,
  now: number,
): ProbeSpan {
  const until = turnEnds(startedAt, turn);
  return {
    rounds: Math.max(1, Math.floor((until - now) / SAMPLE_EVERY_MS)),
    until,
  };
}

export function probeJob(input: {
  name: string;
  node: string | null;
  targets: ProbeTarget[];
  span: ProbeSpan;
}): V1Job {
  const labels = {
    [PROBE_LABEL]: 'live',
    'app.kubernetes.io/managed-by': 'flui',
  };
  const seconds = Math.max(
    1,
    Math.ceil((input.span.until - Date.now()) / 1000),
  );
  const deadline = seconds + LAST_LINE_SECONDS;
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: input.name, namespace: PROBE_NAMESPACE, labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: deadline,
      ttlSecondsAfterFinished: GONE_AFTER_SECONDS,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          terminationGracePeriodSeconds: 1,
          activeDeadlineSeconds: deadline,
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          tolerations: [{ operator: 'Exists' }],
          ...(input.node ? { nodeName: input.node } : {}),
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 65534,
            seccompProfile: { type: 'RuntimeDefault' },
          },
          containers: [
            {
              name: 'measure',
              image: DATA_COPY_IMAGE,
              command: ['python3', '-c', PROBE_SCRIPT],
              env: [
                { name: 'TARGETS', value: JSON.stringify(input.targets) },
                { name: 'EVERY', value: String(SAMPLE_EVERY_MS / 1000) },
                { name: 'TIMEOUT', value: String(CONNECT_TIMEOUT_SECONDS) },
                { name: 'ROUNDS', value: String(input.span.rounds) },
                { name: 'FOR', value: String(seconds) },
              ],
              resources: {
                requests: { cpu: '5m', memory: '16Mi' },
                limits: { memory: '48Mi' },
              },
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ['ALL'] },
              },
            },
          ],
        },
      },
    },
  };
}

/** One line of the program: anything that is not a measure is skipped. */
export function parseSample(line: string): Omit<LiveSample, 'at'> | null {
  try {
    const { link, ms } = JSON.parse(line) as { link: unknown; ms: unknown };
    if (typeof link !== 'string') return null;
    if (ms !== null && typeof ms !== 'number') return null;
    return { link, ms: ms as number | null };
  } catch {
    return null;
  }
}
