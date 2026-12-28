import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CommandReplayInterceptor } from './command-replay.interceptor';

/**
 * Imported last by the application: global interceptors run in the order their
 * modules are imported, and nothing may stand between this one and the route.
 */
@Module({
  providers: [{ provide: APP_INTERCEPTOR, useClass: CommandReplayInterceptor }],
})
export class CommandReplayModule {}
