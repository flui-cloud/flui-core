import type { V1Job, V1PodSpec } from '@kubernetes/client-node';
import { DATA_COPY_IMAGE } from '../../../config/platform-images.config';

/** What one direction may move: whichever limit comes first ends it. */
export const SPEED_BYTES = 100_000_000;
export const SPEED_SECONDS = 8;
/** One direction with its two programs starting, and the first download of their image. */
export const DIRECTION_MS = 75_000;

/**
 * One of their own, there only during a test. The program that sends is reached
 * from outside, so it is not among Flui's; and the rules on what applications
 * may reach would stop it among theirs.
 */
export const SPEED_NAMESPACE = 'flui-network-speed';
export const SPEED_NAMESPACE_LABELS = {
  'app.kubernetes.io/managed-by': 'flui',
  'flui.cloud/scope': 'system',
};
export const SPEED_LABEL = 'flui.cloud/network-speed-test';
export const SPEED_PORT = 8080;
const GONE_AFTER_SECONDS = 60;

export interface SpeedStep {
  bytes: number;
  seconds: number;
}

/** Sends once, to who knows the path, and exits: nothing is left to download again. */
const SEND_SCRIPT = `
import http.server, os, threading, time
path = "/" + os.environ["TOKEN"]
limit, seconds = int(os.environ["BYTES"]), float(os.environ["SECONDS"])
block = os.urandom(1 << 20)
once = threading.Lock()
class Sender(http.server.BaseHTTPRequestHandler):
    timeout = 10
    def do_GET(self):
        if self.path == "/ready":
            self.send_response(204); self.end_headers(); return
        if self.path != path or not once.acquire(blocking=False):
            self.send_error(404); return
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.end_headers()
            sent, began = 0, time.monotonic()
            while sent < limit and time.monotonic() - began < seconds:
                part = block[:min(len(block), limit - sent)]
                self.wfile.write(part)
                sent += len(part)
        except OSError:
            pass
        finally:
            threading.Thread(target=self.server.shutdown).start()
    def log_message(self, *args):
        pass
server = http.server.ThreadingHTTPServer(("", ${SPEED_PORT}), Sender)
server.daemon_threads = True
stop = threading.Timer(float(os.environ["FOR"]), server.shutdown)
stop.daemon = True
stop.start()
server.serve_forever()
`.trim();

/**
 * Downloads and says how far it got. The certificate is not checked: the name
 * lives for a minute and has none of its own, and what travels is noise.
 */
const RECEIVE_SCRIPT = String.raw`
import json, os, socket, ssl, sys, time
host, path = os.environ["HOST"], "/" + os.environ["TOKEN"]
address, port = os.environ["ADDRESS"], int(os.environ["PORT"])
until = time.monotonic() + float(os.environ["FOR"])
def open_it():
    raw = socket.create_connection((address, port), 5)
    if os.environ["SECURE"] == "yes":
        raw = ssl._create_unverified_context().wrap_socket(raw, server_hostname=host)
    raw.settimeout(10)
    raw.sendall(("GET %s HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n" % (path, host)).encode())
    head = b""
    while b"\r\n\r\n" not in head:
        part = raw.recv(4096)
        if not part: raise OSError("closed")
        head += part
    if head.split(b" ", 2)[1] != b"200":
        raw.close()
        raise OSError("not there yet")
    return raw, len(head.split(b"\r\n\r\n", 1)[1])
while True:
    try:
        raw, got = open_it()
        break
    except OSError:
        if time.monotonic() > until: sys.exit(1)
        time.sleep(1)
buffer, began, said = bytearray(1 << 20), time.monotonic(), 0
last = began
def say(done):
    print(json.dumps({"bytes": got, "seconds": round(last - began, 6), "done": done}), flush=True)
while True:
    try:
        n = raw.recv_into(buffer)
    except OSError:
        sys.exit(1)
    if not n: break
    got, last = got + n, time.monotonic()
    if last - said > 0.5:
        said = last
        say(False)
say(True)
`.trim();

function programJob(input: {
  name: string;
  node: string | null;
  until: number;
  role: 'send' | 'receive';
  script: string;
  env: Record<string, string>;
  listens?: boolean;
}): V1Job {
  const labels = {
    [SPEED_LABEL]: input.role,
    'app.kubernetes.io/managed-by': 'flui',
    'flui.cloud/speed-program': input.name,
  };
  const deadline = Math.max(1, Math.ceil((input.until - Date.now()) / 1000));
  const pod: V1PodSpec = {
    restartPolicy: 'Never',
    terminationGracePeriodSeconds: 1,
    activeDeadlineSeconds: deadline,
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    // Without a server of its own it goes only where new work goes.
    ...(input.node
      ? { nodeName: input.node, tolerations: [{ operator: 'Exists' }] }
      : {}),
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 65534,
      seccompProfile: { type: 'RuntimeDefault' },
    },
    containers: [
      {
        name: 'measure',
        image: DATA_COPY_IMAGE,
        command: ['python3', '-c', input.script],
        env: Object.entries({
          ...input.env,
          FOR: String(deadline),
        }).map(([name, value]) => ({ name, value })),
        ...(input.listens
          ? {
              ports: [{ containerPort: SPEED_PORT }],
              readinessProbe: {
                httpGet: { path: '/ready', port: SPEED_PORT },
                periodSeconds: 1,
              },
            }
          : {}),
        resources: {
          requests: { cpu: '10m', memory: '32Mi' },
          limits: { memory: '96Mi' },
        },
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ['ALL'] },
        },
      },
    ],
  };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: input.name, namespace: SPEED_NAMESPACE, labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: deadline,
      ttlSecondsAfterFinished: GONE_AFTER_SECONDS,
      template: { metadata: { labels }, spec: pod },
    },
  };
}

export function sendJob(input: {
  name: string;
  node: string | null;
  token: string;
  until: number;
}): V1Job {
  return programJob({
    ...input,
    role: 'send',
    script: SEND_SCRIPT,
    listens: true,
    env: {
      TOKEN: input.token,
      BYTES: String(SPEED_BYTES),
      SECONDS: String(SPEED_SECONDS),
    },
  });
}

export function receiveJob(input: {
  name: string;
  node: string | null;
  token: string;
  until: number;
  host: string;
  address: string;
  port: number;
  secure: boolean;
}): V1Job {
  return programJob({
    ...input,
    role: 'receive',
    script: RECEIVE_SCRIPT,
    env: {
      TOKEN: input.token,
      HOST: input.host,
      ADDRESS: input.address,
      PORT: String(input.port),
      SECURE: input.secure ? 'yes' : 'no',
    },
  });
}

export function parseStep(
  line: string,
): (SpeedStep & { done: boolean }) | null {
  try {
    const { bytes, seconds, done } = JSON.parse(line) as Record<
      string,
      unknown
    >;
    if (typeof bytes !== 'number' || typeof seconds !== 'number') return null;
    return { bytes, seconds, done: done === true };
  } catch {
    return null;
  }
}

/** Megabits a second, or null when nothing arrived. */
export function megabits({ bytes, seconds }: SpeedStep): number | null {
  if (bytes <= 0 || seconds <= 0) return null;
  return Math.round((bytes * 8) / seconds / 1e5) / 10;
}
