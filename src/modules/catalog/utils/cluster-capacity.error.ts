import { BadRequestException } from '@nestjs/common';

/** The cluster under an install has no room for it: a guest is told the trial is full instead. */
export class ClusterCapacityError extends BadRequestException {
  constructor(
    message: string,
    readonly appName: string,
  ) {
    super(message);
  }
}
