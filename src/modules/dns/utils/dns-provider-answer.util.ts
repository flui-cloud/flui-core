import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { ModuleCallError } from '../../providers/module-host/module-error';

/** What a provider refuses is told to the person who asked, in its own words. */
export async function answerOfProvider<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof ModuleCallError)) throw error;
    if (error.code === 'permission_denied') {
      throw new BadRequestException(
        `${error.message} Connect a key for DNS in the page of the provider: the account key does not need to open more.`,
      );
    }
    throw error.retryable
      ? new BadGatewayException(error.message)
      : new BadRequestException(error.message);
  }
}
