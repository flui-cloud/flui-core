import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, from, of, switchMap } from 'rxjs';
import {
  DELEGATED_COMMAND,
  REPLAYED_RESULT,
  RequestWithCommand,
  RequestWithReplay,
} from './delegated-command';

/**
 * Between the guards and the route. An approved command records here that its
 * effect is about to happen; a repeated call is answered here with what the
 * first one got, and the route is not reached a second time.
 */
@Injectable()
export class CommandReplayInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context
      .switchToHttp()
      .getRequest<RequestWithCommand & RequestWithReplay>();
    const replay = req?.[REPLAYED_RESULT];
    if (replay) return of(replay.value);
    const command = req?.[DELEGATED_COMMAND];
    if (!command) return next.handle();
    return from(command.onDispatch()).pipe(switchMap(() => next.handle()));
  }
}
