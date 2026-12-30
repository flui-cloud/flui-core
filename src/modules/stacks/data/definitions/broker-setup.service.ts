import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import axios, { AxiosInstance } from 'axios';
import { NatsConnection, connect } from 'nats';
import type { CreateTopicSpec, KafkaClient } from '../../../../kafka-client';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import { KafkaAdapter } from '../../../database-console/engine/kafka.adapter';
import { OpenBaoAdapter } from '../../../database-console/engine/openbao.adapter';
import { KafkaConnectionResolver } from '../../../database-console/services/kafka-connection.resolver';
import { KubePortForwardService } from '../../../database-console/services/kube-port-forward.service';
import { MessagingConnectionResolver } from '../../../database-console/services/messaging-connection.resolver';
import { SecretsBootstrapService } from '../../../database-console/services/secrets-bootstrap.service';
import { SecretsConnectionResolver } from '../../../database-console/services/secrets-connection.resolver';
import { OWN_ACCOUNT, keepsAny } from '../real/engines/nats.core';
import {
  Kept,
  NothingCame,
  RabbitDefinitions,
  atMost,
  consumerFor,
  inOrderOfFilling,
  isFilledFromOutside,
  isTellable,
  rabbitFor,
  streamFor,
  topicFor,
  withoutSecrets,
} from './definitions.core';
import type { SourceConnector } from './connectors.core';

type Loose = Record<string, unknown>;
export interface StreamSetup {
  stream: Loose;
  consumers: Loose[];
}
type At = Pick<ApplicationEntity, 'id' | 'clusterId' | 'k8sNamespace' | 'port'>;

const CONNECT_PORT = 8083;
/** After one is made the next has to wait until the work is shared out again. */
const CONNECTOR_MS = 30_000;
const CONNECTOR_LOOK_MS = 1_000;
const ANY_ANSWER = { validateStatus: () => true };
const EXAMPLE = 'flui-example';
/** What passes through a NATS while its streams are asked for. */
const TOLD = [
  '$JS.EVENT.ADVISORY.API',
  '$JS.API.INFO',
  '$JS.API.STREAM.LIST',
  '$JS.API.CONSUMER.LIST.x',
  '_INBOX.x',
  '_INBOX.x.1',
];
/** Of JetStream: a stream or consumer of this name is there, set up in another way. */
const THERE_ALREADY = new Set([10058, 10148]);

/**
 * How each broker is asked what it is set up with, and told. Every call goes
 * through the tunnel of the consoles, so neither side ever gets a way to the
 * other. The methods called `read…` change nothing.
 */
@Injectable()
export class BrokerSetupService {
  constructor(
    private readonly tunnels: KubePortForwardService,
    private readonly kafka: KafkaConnectionResolver,
    private readonly kafkaClients: KafkaAdapter,
    private readonly messaging: MessagingConnectionResolver,
    private readonly secrets: SecretsConnectionResolver,
    private readonly secretsStart: SecretsBootstrapService,
    private readonly vault: OpenBaoAdapter,
  ) {}

  readTopics(
    kubeconfig: string,
    app: At,
  ): Promise<Required<CreateTopicSpec>[]> {
    return this.onKafka(kubeconfig, app, async (client) => {
      const topics = (await client.listTopics()).filter((t) => !t.internal);
      atMost('kafka', {
        topic: topics.length,
        partition: topics.reduce((n, t) => n + t.partitions, 0),
      });
      return client.topicSpecs();
    });
  }

  makeTopics(
    kubeconfig: string,
    app: At,
    topics: CreateTopicSpec[],
  ): Promise<void> {
    return this.onKafka(kubeconfig, app, async (client) => {
      const { brokers } = await client.clusterInfo();
      await client.createTopics(
        topics.map((topic) => topicFor(topic, brokers.length)),
      );
    });
  }

  /**
   * Of its monitoring, which leaves nothing in the original. Asked itself, a
   * server tells of it, and a stream may keep what it tells: `heard` names those.
   */
  async readStreams(
    kubeconfig: string,
    app: At,
    secrets: string[],
  ): Promise<Kept<StreamSetup> & { outside: number; heard: string[] }> {
    const watched = await this.onMonitoring(kubeconfig, app, streamsWatched)
      // Not every NATS has it open.
      .catch((error) => {
        if (error instanceof NothingCame) throw error;
        return null;
      });
    const all =
      watched ?? (await this.onNats(kubeconfig, app, streamsAskedFor));
    const own = all.filter(({ stream }) => !isFilledFromOutside(stream));
    return {
      ...withoutSecrets(own, secrets),
      outside: all.length - own.length,
      heard: watched
        ? []
        : all
            .filter(({ stream }) => keepsAny(TOLD)({ config: stream }))
            .map(({ stream }) => stream.name as string)
            .filter((name) => isTellable(name, secrets)),
    };
  }

  makeStreams(
    kubeconfig: string,
    app: At,
    setups: StreamSetup[],
  ): Promise<void> {
    return this.onNats(kubeconfig, app, async (nc) => {
      const jsm = await nc.jetstreamManager();
      const once = async (make: () => Promise<unknown>) => {
        try {
          await make();
        } catch (error) {
          const { api_error } = error as { api_error?: { err_code: number } };
          if (!THERE_ALREADY.has(api_error?.err_code)) throw error;
        }
      };
      const streams = inOrderOfFilling(setups.map((s) => streamFor(s.stream)));
      for (const stream of streams) {
        await once(() => jsm.streams.add(stream as never));
      }
      for (const { stream, consumers } of setups) {
        for (const consumer of consumers) {
          await once(() =>
            jsm.consumers.add(
              stream.name as string,
              consumerFor(consumer) as never,
            ),
          );
        }
      }
    });
  }

  async readQueues(kubeconfig: string, app: At): Promise<RabbitDefinitions> {
    return this.onRabbit(kubeconfig, app, async (http) => {
      const { data } = await http.get<RabbitDefinitions>('/api/definitions');
      atMost('rabbitmq', {
        queue: data.queues?.length,
        exchange: data.exchanges?.length,
        binding: data.bindings?.length,
        'virtual host': data.vhosts?.length,
      });
      return data;
    });
  }

  makeQueues(
    kubeconfig: string,
    app: At,
    found: RabbitDefinitions,
    secrets: string[],
  ): Promise<Omit<ReturnType<typeof rabbitFor>, 'definitions'>> {
    return this.onRabbit(kubeconfig, app, async (http, user) => {
      const { definitions, ...said } = rabbitFor(found, user, secrets);
      await http.post('/api/definitions', definitions);
      return said;
    });
  }

  readConnectors(kubeconfig: string, app: At): Promise<SourceConnector[]> {
    return this.onConnect(kubeconfig, app, async (http) => {
      const { data } = await http.get<
        Record<string, { info: SourceConnector }>
      >('/connectors', { params: { expand: 'info' } });
      const all = Object.values(data);
      atMost('debezium', { connector: all.length });
      return all.map(({ info }) => ({
        name: info.name,
        config: info.config,
      }));
    });
  }

  /** Never runs, not even for a moment. Null when it was seen there, otherwise why it is not. */
  makeConnector(
    kubeconfig: string,
    app: At,
    connector: SourceConnector,
  ): Promise<string | null> {
    return this.onConnect(kubeconfig, app, async (http) => {
      const until = Date.now() + CONNECTOR_MS;
      for (;;) {
        const state = await makeStopped(http, connector);
        if (!('waits' in state)) return state.refused;
        if (Date.now() >= until) {
          throw Object.assign(new Error(state.waits), { code: state.waits });
        }
        await sleep(CONNECTOR_LOOK_MS);
      }
    });
  }

  /** Opens an empty one with keys of its own, which it keeps for itself. */
  async openVault(
    kubeconfig: string,
    app: At,
    { example }: { example: boolean },
  ): Promise<void> {
    const resolved = await this.secrets.resolve({
      appId: app.id,
      fluiUserId: '',
    });
    await this.through(kubeconfig, app, resolved.target.port, async (port) => {
      const token = await this.secretsStart.ensureReady(resolved, port);
      if (!example) return;
      const { useTls, mount } = resolved;
      const vault = await this.vault.connect({
        host: '127.0.0.1',
        port,
        token,
        useTls,
        mount,
      });
      if (await vault.read(EXAMPLE)) return;
      await vault.write(EXAMPLE, {
        note: 'Made by Flui for this temporary instance. Nothing of the original is here.',
      });
    });
  }

  private async onKafka<T>(
    kubeconfig: string,
    app: At,
    work: (client: KafkaClient) => Promise<T>,
  ): Promise<T> {
    const { target, sasl } = await this.kafka.resolve({
      appId: app.id,
      fluiUserId: '',
    });
    return this.through(kubeconfig, app, target.port, async (port) => {
      const client = this.kafkaClients.connect({
        host: '127.0.0.1',
        port,
        sasl,
      });
      try {
        return await work(client);
      } finally {
        await client.close();
      }
    });
  }

  private async onNats<T>(
    kubeconfig: string,
    app: At,
    work: (nc: NatsConnection) => Promise<T>,
  ): Promise<T> {
    const { target } = await this.messaging.resolve({
      appId: app.id,
      fluiUserId: '',
    });
    return this.through(kubeconfig, app, target.clientPort, async (port) => {
      const nc = await connect({
        servers: `127.0.0.1:${port}`,
        timeout: 15_000,
        reconnect: false,
        maxReconnectAttempts: 0,
        name: 'flui',
      });
      try {
        return await work(nc);
      } finally {
        await nc.close();
      }
    });
  }

  private async onMonitoring<T>(
    kubeconfig: string,
    app: At,
    work: (http: AxiosInstance) => Promise<T>,
  ): Promise<T> {
    const { target } = await this.messaging.resolve({
      appId: app.id,
      fluiUserId: '',
    });
    return this.through(kubeconfig, app, target.port, (port) =>
      work(httpAt(port)),
    );
  }

  private async onRabbit<T>(
    kubeconfig: string,
    app: At,
    work: (http: AxiosInstance, user: string) => Promise<T>,
  ): Promise<T> {
    const { target, credentials } = await this.messaging.resolve({
      appId: app.id,
      fluiUserId: '',
    });
    return this.through(kubeconfig, app, target.port, (port) =>
      work(httpAt(port, credentials), credentials.username),
    );
  }

  private onConnect<T>(
    kubeconfig: string,
    app: At,
    work: (http: AxiosInstance) => Promise<T>,
  ): Promise<T> {
    return this.through(kubeconfig, app, app.port || CONNECT_PORT, (port) =>
      work(httpAt(port)),
    );
  }

  private async through<T>(
    kubeconfig: string,
    { id, k8sNamespace }: At,
    port: number,
    work: (localPort: number) => Promise<T>,
  ): Promise<T> {
    const tunnel = await this.tunnels.open(
      kubeconfig,
      k8sNamespace,
      `flui-app-id=${id}`,
      port,
    );
    try {
      return await work(tunnel.localPort);
    } finally {
      await tunnel.dispose();
    }
  }
}

const httpAt = (
  port: number,
  auth?: { username: string; password: string },
): AxiosInstance =>
  axios.create({
    maxRedirects: 0,
    baseURL: `http://127.0.0.1:${port}`,
    timeout: 60_000,
    auth,
  });

interface Watched {
  server_id?: string;
  disabled?: boolean;
  streams?: number;
  consumers?: number;
  meta_cluster?: object;
  account_details?: Array<{
    name: string;
    stream_detail?: Array<{
      config?: Loose;
      consumer_detail?: Array<{ config?: Loose }>;
    }>;
  }>;
}

const durable = (consumers: Array<{ config: Loose }> = []): Loose[] =>
  // The others go away with whoever reads.
  consumers.map((c) => c.config).filter((c) => c.durable_name);

function withinReach(all: StreamSetup[]): StreamSetup[] {
  atMost('nats', {
    stream: all.length,
    'durable consumer': all.reduce((n, s) => n + s.consumers.length, 0),
  });
  return all;
}

/**
 * Null when that is not all there is: a server that is starting, or one of
 * several, knows only a part, and with more accounts it is not said which one
 * Flui signs in to.
 */
async function streamsWatched(
  http: AxiosInstance,
): Promise<StreamSetup[] | null> {
  await http.get('/healthz');
  const { data } = await http.get<Watched>('/jsz', {
    params: { accounts: true, streams: true, config: true, consumers: true },
  });
  if (!data.server_id || data.disabled || data.meta_cluster) return null;
  const accounts = data.account_details ?? [];
  if (accounts.some((a) => a.name !== OWN_ACCOUNT)) return null;
  const streams = accounts.flatMap((a) => a.stream_detail ?? []);
  const consumers = streams.flatMap((s) => s.consumer_detail ?? []);
  const whole =
    streams.length === data.streams &&
    consumers.length === (data.consumers ?? consumers.length) &&
    [...streams, ...consumers].every((one) => one.config);
  if (!whole) return null;
  return withinReach(
    streams.map(({ config, consumer_detail }) => ({
      stream: config,
      consumers: durable(consumer_detail as Array<{ config: Loose }>),
    })),
  );
}

async function streamsAskedFor(nc: NatsConnection): Promise<StreamSetup[]> {
  const jsm = await nc.jetstreamManager();
  const all: StreamSetup[] = [];
  for await (const { config } of jsm.streams.list()) {
    const consumers: Array<{ config: Loose }> = [];
    for await (const found of jsm.consumers.list(config.name)) {
      consumers.push(found as unknown as { config: Loose });
    }
    all.push({
      stream: config as unknown as Loose,
      consumers: durable(consumers),
    });
    withinReach(all);
  }
  return all;
}

/** Asks for it, stopped, and looks at what became of that. Can be asked again. */
async function makeStopped(
  http: AxiosInstance,
  connector: SourceConnector,
): Promise<{ refused: string | null } | { waits: string }> {
  const { status } = await http.post(
    '/connectors',
    { ...connector, initial_state: 'STOPPED' },
    ANY_ANSWER,
  );
  // 409 is also what it says while it is busy sharing out its work, and 404 for a moment as it starts.
  if (status >= 500 || status === 404)
    return { waits: `It answered ${status}.` };
  if (status >= 300 && status !== 409) {
    return { refused: `Debezium did not accept it (HTTP ${status}).` };
  }
  const at = `/connectors/${encodeURIComponent(connector.name)}`;
  const there = await http.get<Loose>(`${at}/config`, ANY_ANSWER);
  if (there.status !== 200) return { waits: 'It is not there yet.' };
  const asked = { ...connector.config, name: connector.name };
  if (!isDeepStrictEqual({ ...there.data }, asked)) {
    return { refused: 'One of its name is there, set up in another way.' };
  }
  const { data } = await http.get<{
    connector?: { state: string };
    tasks?: unknown[];
  }>(`${at}/status`, ANY_ANSWER);
  return data.connector?.state === 'STOPPED' && !data.tasks?.length
    ? { refused: null }
    : { waits: 'It is not stopped yet.' };
}
