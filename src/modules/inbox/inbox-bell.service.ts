import { Injectable } from '@nestjs/common';
import type { ScalingBell } from '../infrastructure/scaling/services/scaling-bell.core';
import type { InboxNote } from './inbox.core';
import { BellNews, bellNote, scalingNote } from './sources/bell.note';

/**
 * The door for the parts of Flui that have news of their own. It knows nothing
 * of the Inbox behind it, so that any module can ring without importing it.
 */
@Injectable()
export class InboxBellService {
  private put?: (note: InboxNote) => Promise<unknown>;

  connect(put: (note: InboxNote) => Promise<unknown>): void {
    this.put = put;
  }

  /** An item the caller has worded itself. */
  async send(note: InboxNote): Promise<void> {
    await this.put?.(note);
  }

  async ring(userIds: string[], news: BellNews): Promise<void> {
    await this.tell(userIds, bellNote(news));
  }

  async ringScaling(
    userIds: string[],
    bell: ScalingBell,
    at: Date,
  ): Promise<void> {
    await this.tell(userIds, scalingNote(bell, at));
  }

  private async tell(
    userIds: string[],
    note: Omit<InboxNote, 'recipientUserId'>,
  ): Promise<void> {
    for (const recipientUserId of new Set(userIds)) {
      await this.put?.({ ...note, recipientUserId });
    }
  }
}
