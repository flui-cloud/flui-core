import { Injectable } from '@nestjs/common';

type Listener = (sessionId: string) => unknown;

/** Tells whoever keeps a connection open for a session that it is over. */
@Injectable()
export class WebSessionEvents {
  private readonly listeners = new Set<Listener>();

  onEnded(listener: Listener): void {
    this.listeners.add(listener);
  }

  ended(sessionId: string): void {
    for (const listener of this.listeners) {
      void Promise.resolve()
        .then(() => listener(sessionId))
        .catch(() => undefined);
    }
  }
}
