import chalk from 'chalk';
import { ApiError } from './api-client';
import type { CliAppService } from './services/cli-app.service';

/** The error says what became of the data, and none of it may be removed. */
const NOT_AS_BEFORE = ['RESTORED_DATA_IN_USE', 'VOLUME_SWAP_UNFINISHED'];

/**
 * A swap that failed does not always leave the application on the data it had.
 * The restored volume is removed only when the server refused it and does not
 * say that it is in use: without an answer nobody knows how far it went.
 */
export async function afterFailedSwap(
  service: Pick<CliAppService, 'deleteSpareVolume'>,
  app: { id: string; name: string },
  { claim, volume }: { claim: string; volume: string },
  error: unknown,
): Promise<void> {
  const { statusCode: status = 0, details } =
    error instanceof ApiError ? error : ({} as Partial<ApiError>);
  if (NOT_AS_BEFORE.includes(details?.code)) return;
  if (status < 400 || status >= 500) {
    console.log(
      chalk.yellow(
        `  Whether the application uses the restored volume ${claim} now is not known, so nothing was removed. See: flui app snapshot list --app ${app.name}`,
      ),
    );
    return;
  }
  // Not possible yet: asked again later, it is still wanted.
  if (status === 409) {
    console.log(
      chalk.yellow(
        `  The restored volume is kept. Later: flui app snapshot swap ${app.name} ${claim} --volume ${volume}`,
      ),
    );
    return;
  }
  // Created by this command a moment ago and never used: leaving it
  // would be a full volume paid for that nobody asked to keep.
  await service
    .deleteSpareVolume(app.id, claim)
    .then(() =>
      console.log(chalk.dim(`  Removed the restored volume ${claim}.`)),
    )
    .catch((failure: unknown) => {
      // It is no longer one of the application: the error says where it is.
      if (failure instanceof ApiError && failure.statusCode === 404) return;
      console.log(
        chalk.yellow(
          `  The restored volume ${claim} is still there: flui app snapshot discard ${app.name} ${claim}`,
        ),
      );
    });
}
