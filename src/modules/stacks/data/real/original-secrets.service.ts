import { Injectable } from '@nestjs/common';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import {
  TELLING,
  SIGN_IN,
  shortIn,
  isPassword,
  isNoSecret,
  isWord,
} from './secret-search.core';
import { EngineCopy } from './engines/engine-copy';
import { engineCopyOf } from './engines/engines.core';
import { valuesOf } from './sign-in.core';

/** What gets into the parts of an original, from wherever each is kept. */
@Injectable()
export class OriginalSecretsService {
  constructor(
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  /**
   * The secrets of the other parts of the original its files cannot be
   * searched for, each with why, those that may be found there without being
   * the secret, and those taken for none. Never a word of what they are.
   */
  async searchedFor(
    kubeconfig: string,
    source: ApplicationEntity,
    parts: ApplicationEntity[],
    labelOf: (app: ApplicationEntity) => string,
  ): Promise<Record<'hidden' | 'words' | 'left', string[]>> {
    const hidden: string[] = [];
    const words: string[] = [];
    const left: string[] = [];
    const all = await this.passwordsOf(kubeconfig, source, parts);
    for (const { of, name, value, isLeft } of all) {
      const which = `${name} of "${labelOf(of)}"`;
      if (isLeft) left.push(which);
      else if (value === null)
        hidden.push(`${which} has no value Flui can read`);
      else if (shortIn(value)) {
        hidden.push(
          `${which} has fewer than ${TELLING} characters, which are found in anything`,
        );
      } else if (isWord(value)) words.push(which);
    }
    return { hidden, words, left };
  }

  /** What opens the other parts of the original, wherever it is kept. */
  async passwordsOf(
    kubeconfig: string,
    source: ApplicationEntity,
    parts: ApplicationEntity[],
  ): Promise<
    Array<{
      of: ApplicationEntity;
      name: string;
      value: string | null;
      isLeft?: boolean;
    }>
  > {
    const found = [];
    for (const of of parts) {
      if (of.id === source.id) continue;
      const values = this.valuesOf(of);
      for (const v of (of.env ?? []).filter(isPassword)) {
        const { name, externalSecretRef: at, pending } = v;
        let value: string | null = values.get(name) ?? '';
        if (at) {
          value = await this.keptIn(kubeconfig, of, at.secretName, at.key);
        } else if (pending) value = null;
        const isLeft = !SIGN_IN.has(name) && isNoSecret(name, value);
        found.push({ of, name, value, isLeft });
      }
      const name = engineCopyOf(of)?.keptAs;
      if (!name) continue;
      const value = await this.keptIn(
        kubeconfig,
        of,
        `${of.slug}-secret`,
        name,
      );
      found.push({ of, name, value });
    }
    return found;
  }

  private async keptIn(
    kubeconfig: string,
    { k8sNamespace }: ApplicationEntity,
    secret: string,
    key: string,
  ): Promise<string | null> {
    const kept = (
      await this.k8s.getResource(kubeconfig, 'Secret', secret, k8sNamespace)
    )?.data?.[key];
    return kept ? Buffer.from(kept, 'base64').toString() : null;
  }

  /** Its variables, and what Flui keeps beside them to get in. */
  async signInOf(
    kubeconfig: string,
    app: ApplicationEntity,
    { keptAs }: EngineCopy,
  ): Promise<Map<string, string>> {
    const values = this.valuesOf(app);
    if (!keptAs) return values;
    const kept = await this.keptIn(
      kubeconfig,
      app,
      `${app.slug}-secret`,
      keptAs,
    );
    return kept ? values.set(keptAs, kept) : values;
  }

  valuesOf(app: ApplicationEntity): Map<string, string> {
    return valuesOf(app, (sealed) => this.encryption.decrypt(sealed));
  }
}
