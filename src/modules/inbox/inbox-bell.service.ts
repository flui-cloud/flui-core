import { Injectable } from '@nestjs/common';
import type { ScalingBell } from '../infrastructure/scaling/services/scaling-bell.core';
import type { InboxHolder, InboxNote } from './inbox.core';
import { BellNews, bellNote, scalingNote } from './sources/bell.note';

/**
 * The door for the parts of Flui that have news of their own. It knows nothing
 * of the Inbox behind it, so that any module can ring without importing it.
 */
@Injectable()
export class InboxBellService {
  private put?: (note: InboxNote) => Promise<unknown>;
  private holders?: (topicKey: string) => Promise<InboxHolder[]>;

  connect(
    put: (note: InboxNote) => Promise<unknown>,
    holders?: (topicKey: string) => Promise<InboxHolder[]>,
  ): void {
    this.put = put;
    this.holders = holders;
  }

  /** An item the caller has worded itself. */
  async send(note: InboxNote): Promise<void> {
    await this.put?.(note);
  }

  /** Followers read it because they read the application, whatever the others need for it. */
  async ring(
    userIds: string[],
    news: BellNews,
    followers: string[] = [],
  ): Promise<void> {
    const note = bellNote(news);
    const told = new Set(userIds);
    const also = followers.filter((id) => !told.has(id));
    await this.tell(userIds, note);
    await this.tell(also, { ...note, needs: null });
    if (news.kind === 'resolved') {
      await this.closeForTheRest(new Set([...told, ...also]), note);
    }
  }

  /** Who was told that it began and is not told any more would read forever that it goes on. */
  private async closeForTheRest(
    told: ReadonlySet<string>,
    note: Omit<InboxNote, 'recipientUserId'>,
  ): Promise<void> {
    for (const holder of (await this.holders?.(note.topicKey)) ?? []) {
      if (told.has(holder.recipientUserId)) continue;
      await this.put?.({ ...note, ...holder, quiet: true, onlyIfThere: true });
    }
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
