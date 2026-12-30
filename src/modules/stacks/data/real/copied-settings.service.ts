import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { factsOf } from '../../core/data-keys.core';
import type { SnapshotComponent } from '../../core/stack-snapshot.core';
import { addressOf, rowOf } from '../../executor/copy-components.service';
import { DataWork } from '../data-work';
import { RealCopyService } from './real-copy.service';

/** What is written of it is read by the application as code. */
const IN_ADDRESS = /^[A-Za-z0-9\-._~%/]*$/;

/** What the applications of a copy are told once data of the original is in it. */
@Injectable()
export class CopiedSettingsService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly copies: RealCopyService,
    private readonly encryption: EncryptionService,
  ) {}

  /** Its files say where the database of the original is, so it is told to go by its own. */
  async giveConnection(
    w: DataWork,
    component: SnapshotComponent,
  ): Promise<void> {
    const { connection } = factsOf(component, w.work.snapshot) ?? {};
    if (!connection) return;
    const app = rowOf(component, w.work);
    const names = Object.entries(connection.variables);
    const env = [
      ...(app.env ?? []).filter((v) => !(v.name in connection.variables)),
      ...names.flatMap(([name, own]) => {
        const v = app.env?.find((e) => e.name === own);
        return v ? [{ ...v, name }] : [];
      }),
    ];
    await w.work.assertCurrent();
    await this.applications.update(app.id, { env });
    app.env = env;
  }

  /** What was copied says where the original answers, and would send people there to sign in. */
  async giveAddresses({ work }: DataWork): Promise<void> {
    for (const component of work.snapshot.components) {
      const { address } = factsOf(component, work.snapshot) ?? {};
      const at = address && addressOf(component, work);
      if (!at) continue;
      const app = rowOf(component, work);
      const { variable, settings, write, isIn } = address;
      const own = app.env?.find((v) => v.name === variable);
      const said = this.copies.valuesOf(app).get(variable) ?? '';
      if (own?.externalSecretRef) continue;
      const missing = settings.filter((setting) => !isIn(setting, said));
      if (!missing.length) continue;
      const path = at.path.replace(/(?<!\/)\/+$/, '');
      const url = `https://${at.host}${IN_ADDRESS.test(path) ? path : ''}`;
      // First, or what is there could end or comment out what follows it.
      const value = [
        missing.map((setting) => write(setting, url)).join(' '),
        said,
      ]
        .filter(Boolean)
        .join('\n');
      const env = [
        ...(app.env ?? []).filter((v) => v !== own),
        own?.secret
          ? {
              name: variable,
              value: this.encryption.encrypt(value),
              secret: true,
            }
          : { name: variable, value },
      ];
      await work.assertCurrent();
      await this.applications.update(app.id, { env });
      app.env = env;
    }
  }

  /** A key an application had of the original is another one in the copy: before it starts, it is given that. */
  async giveKeys(w: DataWork, database: SnapshotComponent): Promise<void> {
    const { components } = w.work.snapshot;
    const sources = await this.partsOf(w);
    const sourceOf = (c: SnapshotComponent) =>
      sources.find((a) => a.id === c.applicationId);
    if (!sourceOf(database)) return;
    const changed = await this.copies.keysChanged(
      w,
      rowOf(database, w.work),
      sourceOf(database),
    );
    if (!changed.size) return;
    for (const component of components) {
      const source = sourceOf(component);
      if (!source || component === database) continue;
      const app = rowOf(component, w.work);
      const env = this.withKeys(app, source, changed);
      if (env.every((v, i) => v === app.env?.[i])) continue;
      await w.work.assertCurrent();
      await this.applications.update(app.id, { env });
      app.env = env;
    }
  }

  partsOf({ work }: DataWork): Promise<ApplicationEntity[]> {
    return this.applications.find({
      where: {
        id: In(work.snapshot.components.map((c) => c.applicationId)),
      },
    });
  }

  private withKeys(
    app: ApplicationEntity,
    source: ApplicationEntity,
    changed: ReadonlyMap<string, string>,
  ): ApplicationEntity['env'] {
    const has = this.copies.valuesOf(app);
    const env = [...(app.env ?? [])];
    for (const [name, old] of this.copies.valuesOf(source)) {
      const key = changed.get(old);
      const at = env.findIndex((v) => v.name === name);
      // What somebody gave it on purpose stays.
      if (!key || (at >= 0 && !env[at].pending && has.get(name) !== old)) {
        continue;
      }
      const value = this.encryption.encrypt(key);
      const { pending: _, ...rest } = env[at] ?? { name };
      env.splice(at < 0 ? env.length : at, 1, {
        ...rest,
        value,
        secret: true,
      });
    }
    return env;
  }
}
