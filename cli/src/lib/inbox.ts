import chalk from 'chalk';
import { tableOf, when } from './alert-history';

export interface InboxItemView {
  id: string;
  kind: string;
  state: string;
  title: string;
  body?: string;
  link?: string;
  read: boolean;
  archived: boolean;
  changedAt: string;
}

export interface InboxView {
  unread: number;
  waiting: number;
  items: InboxItemView[];
}

const STATE: Record<string, string> = {
  waiting: chalk.yellow('needs your answer'),
  expired: 'expired',
  running: 'under way',
  attention: chalk.yellow('needs a look'),
  done: chalk.green('done'),
  failed: chalk.red('failed'),
  closed: 'closed',
  info: 'info',
};

export function inboxTable(items: InboxItemView[]): string {
  return tableOf(
    ['ID', 'CHANGED (UTC)', 'NEW', 'WHAT', 'STATE'],
    items.map((i) => [
      i.id,
      when(i.changedAt),
      i.read ? '' : 'new',
      i.title,
      STATE[i.state] ?? i.state,
    ]),
  );
}

export function inboxSummary({ unread, waiting }: InboxView): string {
  const answers =
    waiting === 1 ? '1 needs your answer' : `${waiting} need your answer`;
  return waiting > 0 ? `${unread} unread, ${answers}.` : `${unread} unread.`;
}
