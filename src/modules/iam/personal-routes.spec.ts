jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ForbiddenException } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { readFileSync } from 'fs';
import { join } from 'path';
import { AccountSessionsController } from '../account/account-sessions.controller';
import { AccountController } from '../account/account.controller';
import { ActionCycleController } from '../action-cycle/action-cycle.controller';
import { AssistantConversationsController } from '../assistant/controllers/assistant-conversations.controller';
import { CURRENT_API_KEY_ID } from '../auth/strategies/api-key.strategy';
import { InboxController } from '../inbox/inbox.controller';
import { EmailChoicesController } from '../observability/emails/email-choices.controller';
import { OperatorsController } from '../operators/operators.controller';
import { NotificationTopicsController } from '../push/notification-topics.controller';
import { PushController } from '../push/push.controller';
import { WorkspacesController } from '../workspaces/workspaces.controller';
import { routeOf } from './constants/instance-key-routes';

type Handler = (...args: unknown[]) => unknown;
type Controller = new (...args: never[]) => object;

const CONTROLLERS: Controller[] = [
  AccountController,
  AccountSessionsController,
  ActionCycleController,
  AssistantConversationsController,
  EmailChoicesController,
  InboxController,
  NotificationTopicsController,
  OperatorsController,
  PushController,
  WorkspacesController,
];
const PERSONAL: string[] = JSON.parse(
  readFileSync(join(__dirname, '__fixtures__', 'personal-writes.json'), 'utf8'),
);
const REQUEST = 0;
const PERSON = { userId: 'u1', email: 'a@b.c', isAdmin: true };

const found = new Map<string, { of: Controller; name: string }>();
for (const of of CONTROLLERS) {
  for (const name of Object.getOwnPropertyNames(of.prototype)) {
    const route = routeOf(of.prototype[name], of);
    if (route) found.set(route, { of, name });
  }
}

/** The handler as it is, with nothing behind it: whoever gets past its own check gets another error. */
const call = async (route: string, credential: object) => {
  const { of, name } = found.get(route)!;
  const args: unknown[] = [];
  for (const [key, { index }] of Object.entries<{ index: number }>(
    Reflect.getMetadata(ROUTE_ARGS_METADATA, of, name),
  )) {
    args[index] =
      Number(key.split(':')[0]) === REQUEST
        ? {
            user: { ...PERSON, ...credential },
            headers: {},
            [CURRENT_API_KEY_ID]: 'k1',
          }
        : {};
  }
  const nothing = Array.from({ length: of.length }, () => ({}));
  const controller = new of(...(nothing as never[]));
  await (controller as Record<string, Handler>)[name](...args);
};

describe('a write about the things of whoever calls it', () => {
  it('is found by its name', () => {
    expect(PERSONAL.filter((route) => !found.has(route))).toEqual([]);
  });

  it.each(PERSONAL)('%s refuses an agent and a limited key', async (route) => {
    for (const credential of [
      { scopes: ['mcp:app:read', 'mcp:app:write'] },
      { projectIds: ['p1'] },
      { applicationIds: ['a1'] },
      { temporaryInstancesOnly: true },
    ]) {
      await expect(call(route, credential)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    }
  });
});
