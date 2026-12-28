import { Injectable } from '@nestjs/common';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { PlannedPush } from './push-message';
import {
  PushKeys,
  PushTarget,
  isPushService,
  pushAuthorization,
  pushKeysFrom,
  pushTopic,
  sealFor,
} from './web-push.core';

const TIMEOUT_MS = 10_000;

/** `gone`: the browser will never take another one from this installation. */
export type PushOutcome = 'sent' | 'gone' | 'failed';

/** Hands one message to the service the browser registered with. */
@Injectable()
export class PushSender {
  private pair?: PushKeys;

  constructor(private readonly encryption: EncryptionService) {}

  get publicKey(): string {
    return this.keys().publicKey;
  }

  async send(target: PushTarget, push: PlannedPush): Promise<PushOutcome> {
    if (!isPushService(target.endpoint)) return 'gone';
    try {
      const answer = await fetch(target.endpoint, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          Authorization: pushAuthorization(target.endpoint, this.keys()),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(push.ttlSeconds),
          Urgency: push.urgent ? 'high' : 'normal',
          ...(push.message.id ? { Topic: pushTopic(push.message.id) } : {}),
        },
        body: new Uint8Array(sealFor(target, JSON.stringify(push.message))),
      });
      await answer.body?.cancel();
      if (answer.ok) return 'sent';
      return [404, 410].includes(answer.status) ? 'gone' : 'failed';
    } catch {
      return 'failed';
    }
  }

  private keys(): PushKeys {
    this.pair ??= pushKeysFrom(this.encryption.deriveSubkey('push.sender'));
    return this.pair;
  }
}
