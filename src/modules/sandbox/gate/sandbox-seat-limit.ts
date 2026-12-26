import { Inject, Injectable } from '@nestjs/common';
import { SharedNumbersService } from '../../../common/shared-numbers/shared-numbers.service';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';

const SEATS = 'sandbox:seats-in-memory';
/** Past this the reading is old enough to be wrong, and only the owner's number holds. */
const VALID_SECONDS = 15 * 60;

/**
 * How many spaces may be held at once: the owner's number, and never more than
 * the memory of the guests' cluster has room for.
 */
@Injectable()
export class SandboxSeatLimit {
  constructor(
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
    private readonly numbers: SharedNumbersService,
  ) {}

  /** What the memory has room for; null when nobody could read it lately. */
  inMemory(): Promise<number | null> {
    return this.numbers.recall(SEATS);
  }

  async now(): Promise<number> {
    const measured = await this.inMemory();
    return measured === null
      ? this.config.maxSlots
      : Math.min(this.config.maxSlots, measured);
  }

  async record(seats: number): Promise<void> {
    await this.numbers.remember(SEATS, seats, VALID_SECONDS);
  }
}
