import { BadRequestException } from '@nestjs/common';

const SUGGESTED_GB = 20;

/** The size of a new cluster's shared disk, never less than the provider makes. */
export function sharedVolumeGb(
  asked: number | undefined,
  smallest = 0,
): number {
  if (asked !== undefined && asked < smallest) {
    throw new BadRequestException(
      `The shared disk is ${asked} GB, and this provider makes none smaller than ${smallest} GB.`,
    );
  }
  return asked ?? Math.max(SUGGESTED_GB, smallest);
}
