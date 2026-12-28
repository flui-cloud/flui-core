import { randomBytes } from 'node:crypto';
import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { ApplicationStatus } from '../../../applications/enums/application-status.enum';
import { ApplicationAccessService } from '../../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../../applications/utils/application-owner.util';
import type { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { nameFor } from '../../core/copy-remap.core';
import { Hole, KnownSecret, isStrong } from '../../core/copy-text.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../../core/stack-snapshot.core';
import { rowOf } from '../../executor/copy-components.service';
import {
  CannotGoOnError,
  OutOfDateError,
  TroubleError,
} from '../../executor/executor-errors';
import { DataPlace, targetOf } from '../data-holder';
import type { DataWork } from '../data-work';
import { DataRun, isGoing, lastOf, withRun } from '../instance-data.core';
import { AskingPersonService } from '../real/asking-person.service';
import { secretForms } from '../step-job.core';
import { engineOf } from '../step-scripts.core';
import { BrokerSetupService } from './broker-setup.service';
import { ConnectorPlace, connectorFor } from './connectors.core';
import {
  Broker,
  NothingCame,
  DefinitionsAsk,
  Withheld,
  brokerOf,
  count,
  isTellable,
  leftForSecrets,
  readsOriginal,
  withoutSecrets,
} from './definitions.core';

/** One that was just started may not answer yet. Tries are ten seconds to half a minute apart. */
const TRIES = 12;

/** What went wrong without what the server said of it, which may have a password in it. */
export function kindOf(error: {
  response?: { status?: number };
  type?: string;
  code?: string | number;
  name?: string;
}): string {
  const { response, type, code, name } = error;
  if (response?.status) return `HTTP ${response.status}`;
  return String(type ?? code ?? name ?? 'Error').slice(0, 80);
}

type To = Pick<DataPlace, 'projectId' | 'clusterId' | 'permanent'>;

/**
 * Gives the brokers of a copy the topics, queues, streams and connectors
 * of the original, once and before anything that needs them starts. Without
 * them they start empty, and it is said.
 */
@Injectable()
export class DefinitionsService {
  private readonly logger = new Logger(DefinitionsService.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly access: ApplicationAccessService,
    private readonly person: AskingPersonService,
    private readonly brokers: BrokerSetupService,
    private readonly encryption: EncryptionService,
  ) {}

  /** For each component something would be read for, why this person does not get it, or null. */
  async withheld(
    user: AuthenticatedUser,
    { components, source }: StackSnapshot,
    to: To,
  ): Promise<Map<string, Withheld | null>> {
    const found = new Map<string, Withheld | null>();
    for (const component of components) {
      if (!readsOriginal(brokerOf(component))) continue;
      const { applicationId } = component;
      if (to.clusterId !== source.clusterId) {
        found.set(applicationId, 'cluster');
        continue;
      }
      const may = await this.mayCopy(user, component, to);
      found.set(applicationId, may ? null : 'permission');
    }
    return found;
  }

  /** What is recorded of whoever asked. Undefined when nothing would come for them. */
  async askOf(
    user: AuthenticatedUser,
    snapshot: StackSnapshot,
    to: To,
    keyId?: string,
  ): Promise<DefinitionsAsk | undefined> {
    const found = await this.withheld(user, snapshot, to);
    if (![...found.values()].includes(null)) return undefined;
    return { by: ownerUserIdFor(user.userId), ...(keyId ? { keyId } : {}) };
  }

  private async mayCopy(
    user: AuthenticatedUser,
    { applicationId }: SnapshotComponent,
    to: To,
  ): Promise<boolean> {
    if (!ownerUserIdFor(user.userId) || user.temporaryInstancesOnly) {
      return false;
    }
    const source = await this.sourceOf(applicationId);
    if (!source) return false;
    try {
      await this.access.assertCanCopyData(user, [source], targetOf(to));
      return true;
    } catch (error) {
      if (error instanceof ForbiddenException) return false;
      throw error;
    }
  }

  /** False while it has to be asked again. */
  async bringIn(w: DataWork, component: SnapshotComponent): Promise<boolean> {
    const broker = brokerOf(component);
    if (!broker) return true;
    const app = rowOf(component, w.work);
    if (readsOriginal(broker) && !askOf(w, app)) return true;
    // The space may be the one the original is in.
    if (!w.held.owns(app)) {
      throw new CannotGoOnError('It is not part of the copy.', component.label);
    }
    let run = lastOf(w.data, { kind: 'definitions', component: app.id });
    if (run && !isGoing(run)) return true;
    if (broker === 'debezium' && this.waitsForDatabase(w)) return false;
    if (!run) {
      run = {
        id: randomBytes(5).toString('hex'),
        kind: 'definitions',
        component: app.id,
        label: component.label,
        step: 'definitions',
        on: null,
        digest: null,
        generation: w.held.generation,
        state: 'starting',
        optional: true,
        startedAt: new Date().toISOString(),
      };
      w.data.runs = withRun(w.data.runs, run);
      await w.save();
    }
    try {
      run.log = (await this.bring(w, broker, component, app)).join('\n');
      run.state = 'done';
    } catch (error) {
      run.reason = await this.whyNot(w, error, run, component);
      run.state = 'failed';
    }
    run.endedAt = new Date().toISOString();
    await w.save();
    return true;
  }

  private async whyNot(
    w: DataWork,
    error: Error,
    run: DataRun,
    { label }: SnapshotComponent,
  ): Promise<string> {
    if (error instanceof OutOfDateError) throw error;
    if (error instanceof NothingCame) return error.message;
    if (error instanceof ForbiddenException) {
      return `Whoever asked for ${w.held.called} may no longer copy data of the original, so it starts empty.`;
    }
    run.tries = (run.tries ?? 0) + 1;
    await w.save();
    if (run.tries < TRIES) {
      throw new TroubleError('It does not answer yet.', label, kindOf(error));
    }
    this.logger.warn(`${label} was not set up: ${kindOf(error)}`);
    return `It could not be set up as the original is, or only in part. ${onceMore(w, 'to try once more')}`;
  }

  private async bring(
    w: DataWork,
    broker: Broker,
    component: SnapshotComponent,
    app: ApplicationEntity,
  ): Promise<string[]> {
    const { kubeconfig } = w;
    if (broker === 'openbao') {
      await w.work.assertCurrent();
      const filled = isFilled(w, app);
      const example = !w.instance.permanent && !filled;
      await this.brokers.openVault(kubeconfig, app, { example });
      const nothing = filled ? '' : ', and empty';
      const inside = example ? ', with one example secret' : nothing;
      return [`Opened with keys of its own${inside}.`];
    }
    const source = await this.sourceOf(component.applicationId);
    if (source?.status !== ApplicationStatus.RUNNING) {
      throw new NothingCame(
        `The original is not running, so it starts empty. ${onceMore(w, 'once it runs')}`,
      );
    }
    if (source.clusterId !== w.instance.clusterId) {
      throw new NothingCame(
        'The original is on another cluster, so it starts empty.',
      );
    }
    await this.person.assertMayCopy(
      askOf(w, app),
      [source],
      targetOf(w.instance),
    );
    const secrets = await this.secretsOf(w);
    const forms = secretForms(
      secrets.map((s) => s.value).filter((v) => isStrong(v)),
    );
    const without = isFilled(w, app)
      ? ''
      : ', without messages or reading positions';
    switch (broker) {
      case 'kafka':
        return this.topics(w, source, app, forms, without);
      case 'nats':
        return this.streams(w, source, app, forms, without);
      case 'rabbitmq':
        return this.queues(w, source, app, forms);
      default:
        return this.connectors(w, source, app, secrets, forms);
    }
  }

  private async topics(
    { kubeconfig, work }: DataWork,
    source: ApplicationEntity,
    app: ApplicationEntity,
    forms: string[],
    without: string,
  ): Promise<string[]> {
    const all = await this.brokers.readTopics(kubeconfig, source);
    const { kept, secret } = withoutSecrets(all, forms);
    await work.assertCurrent();
    await this.brokers.makeTopics(kubeconfig, app, kept);
    return [
      `${count(kept.length, 'topic')}${without}.`,
      ...leftForSecrets(secret, 'topic'),
    ];
  }

  private async streams(
    { kubeconfig, work }: DataWork,
    source: ApplicationEntity,
    app: ApplicationEntity,
    forms: string[],
    without: string,
  ): Promise<string[]> {
    const { kept, secret, outside, heard } = await this.brokers.readStreams(
      kubeconfig,
      source,
      forms,
    );
    await work.assertCurrent();
    await this.brokers.makeStreams(kubeconfig, app, kept);
    const readers = kept.reduce((n, s) => n + s.consumers.length, 0);
    return [
      `${count(kept.length, 'stream')} and ${count(readers, 'durable consumer')}${without}.`,
      ...leftForSecrets(secret, 'stream'),
      ...(outside
        ? [
            `${count(outside, 'stream')} left behind, because they are filled from another server.`,
          ]
        : []),
      ...(heard.length
        ? [
            `Reading them left a few notices of NATS itself in ${heard.map((name) => `"${name}"`).join(', ')} of the original, which ${heard.length === 1 ? 'keeps' : 'keep'} them.`,
          ]
        : []),
    ];
  }

  private async queues(
    { kubeconfig, work }: DataWork,
    source: ApplicationEntity,
    app: ApplicationEntity,
    forms: string[],
  ): Promise<string[]> {
    const found = await this.brokers.readQueues(kubeconfig, source);
    await work.assertCurrent();
    const { counts, links, secret, along } = await this.brokers.makeQueues(
      kubeconfig,
      app,
      found,
      forms,
    );
    const others = Math.max((found.users ?? []).length - 1, 0);
    return [
      `${count(counts.queues, 'queue')}, ${count(counts.exchanges, 'exchange')}, ${count(counts.bindings, 'binding')} and ${count(counts.policies, 'policy', 'policies')}, without messages.`,
      ...(others
        ? [
            `${count(others, 'other user')} of the original left behind: what signs in as one of them does not get in.`,
          ]
        : []),
      ...(links
        ? [`${count(links, 'link')} to other brokers left behind.`]
        : []),
      ...leftForSecrets(secret, 'definition'),
      ...(along
        ? [
            `${count(along, 'definition')} left behind with the virtual host ${along === 1 ? 'it is' : 'they are'} in.`,
          ]
        : []),
    ];
  }

  private async connectors(
    w: DataWork,
    source: ApplicationEntity,
    app: ApplicationEntity,
    secrets: KnownSecret[],
    forms: string[],
  ): Promise<string[]> {
    const { snapshot } = w.work;
    const variables = this.valuesOf(app);
    const kafka = variables.get('BOOTSTRAP_SERVERS') ?? '';
    const inside = snapshot.components.some((c) =>
      kafka.split(/[.:,]/).includes(`${rowOf(c, w.work).slug}-svc`),
    );
    if (!inside) {
      throw new NothingCame(
        `It writes to a Kafka that is not in ${w.held.called}, so it has no connectors.`,
      );
    }
    const all = await this.brokers.readConnectors(w.kubeconfig, source);
    // What it is called is said, so no password may be in it.
    const found = all.filter((c) => isTellable(c.name, forms));
    const place: ConnectorPlace = {
      code: w.instance.code,
      names: snapshot.names,
      secrets,
      variables,
      fill: (hole) => this.nameIn(w, hole),
      signIn: (id) => this.signIn(w, id),
    };
    const said: string[] = [];
    let made = 0;
    for (const connector of found) {
      const planned = connectorFor(connector, place);
      if ('refused' in planned) {
        said.push(`"${connector.name}" was not made. ${planned.refused}`);
        continue;
      }
      const { name, config, missing } = planned;
      await w.work.assertCurrent();
      const refused = await this.brokers.makeConnector(w.kubeconfig, app, {
        name,
        config,
      });
      if (refused) {
        said.push(
          `"${connector.name}" was not made. ${refused}${missing.length ? ` It would have gone without ${missing.join(', ')}.` : ''}`,
        );
        continue;
      }
      made++;
      if (missing.length) {
        said.push(
          `"${name}" goes without ${missing.join(', ')}: passwords, files of the original and what Flui does not know stay behind. Look at it before you start it.`,
        );
      }
    }
    return [
      `${count(made, 'connector')}, stopped, with new names. They read the database of ${w.held.called} once somebody starts them.`,
      ...leftForSecrets(all.length - found.length, 'connector'),
      ...said,
    ];
  }

  /** It signs in to the database of the copy when a connector is made. */
  private waitsForDatabase({ work }: DataWork): boolean {
    return work.snapshot.components.some((c) => {
      const row = rowOf(c, work);
      return (
        engineOf(row) === 'postgres' && row.status !== ApplicationStatus.RUNNING
      );
    });
  }

  private nameIn(w: DataWork, hole: Hole): string | null {
    const { snapshot, rows } = w.work;
    const slugs = snapshot.components.map((source) => ({
      source,
      slug: rowOf(source, w.work).slug,
    }));
    const installs = snapshot.installs.flatMap(({ id, name }) => {
      const row = rows.installs.find((i) => i.componentName === name);
      return row ? [{ id, slug: row.slug }] : [];
    });
    return (
      nameFor(
        {
          components: slugs,
          installs,
          shared: [],
          destination: { namespace: w.namespace },
        } as never,
        hole,
      ) ?? null
    );
  }

  private signIn(
    { work }: DataWork,
    applicationId: string,
  ): ReturnType<ConnectorPlace['signIn']> {
    const component = work.snapshot.components.find(
      (c) => c.applicationId === applicationId,
    );
    if (!component) return null;
    const row = rowOf(component, work);
    if (engineOf(row) !== 'postgres') return null;
    const has = this.valuesOf(row);
    const password = has.get('POSTGRES_PASSWORD');
    const user = has.get('POSTGRES_USER') || 'postgres';
    return password ? { user, password } : null;
  }

  private sourceOf(id: string): Promise<ApplicationEntity | null> {
    return this.applications.findOne({
      where: {
        id,
        deletedAt: IsNull(),
        status: Not(ApplicationStatus.DELETING),
      },
    });
  }

  /** Every password of the original Flui keeps, to be recognised wherever it was written. */
  private async secretsOf({ work }: DataWork): Promise<KnownSecret[]> {
    const found: KnownSecret[] = [];
    for (const { applicationId } of work.snapshot.components) {
      const source = await this.sourceOf(applicationId);
      for (const v of source?.env ?? []) {
        if (!v.secret || !v.value || v.pending || v.externalSecretRef) continue;
        found.push({
          app: applicationId,
          variable: v.name,
          value: this.encryption.decrypt(v.value),
        });
      }
    }
    return found;
  }

  private valuesOf({ env }: ApplicationEntity): Map<string, string> {
    return new Map(
      (env ?? [])
        .filter((v) => v.value && !v.pending && !v.externalSecretRef)
        .map((v) => [
          v.name,
          v.secret ? this.encryption.decrypt(v.value) : v.value,
        ]),
    );
  }
}

/** What the original has in it is copied into this one as well. */
const isFilled = ({ data }: DataWork, { id }: ApplicationEntity): boolean =>
  data.real?.state === 'copying' && data.real.databases.includes(id);

/** Who asked for what is in it asked for how it is set up too, whoever made the copy. */
const askOf = (
  w: DataWork,
  app: ApplicationEntity,
): DefinitionsAsk | undefined =>
  isFilled(w, app) ? w.instance.realData : w.wanted.definitions;

/** What is left to a person when it starts empty. */
const onceMore = ({ instance }: DataWork, when: string): string =>
  instance.permanent
    ? 'Set it up yourself, or make another copy.'
    : `Create the data of this temporary instance again ${when}.`;
