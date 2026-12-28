import { Injectable, Logger } from '@nestjs/common';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { CommandArguments } from './command.core';

const MAX_RESULT_CHARS = 256 * 1024;

/** Arguments can carry a password a person typed, so they are only ever stored under the platform key. */
@Injectable()
export class CommandSealerService {
  private readonly logger = new Logger(CommandSealerService.name);

  constructor(private readonly encryption: EncryptionService) {}

  sealArguments(args: CommandArguments): string {
    return this.encryption.encrypt(JSON.stringify(args));
  }

  openArguments(sealed: string): CommandArguments {
    return JSON.parse(this.encryption.decrypt(sealed)) as CommandArguments;
  }

  /** Null when the answer cannot be kept; the command's own outcome still stands. */
  sealResult(value: unknown): string | null {
    try {
      const text = JSON.stringify({ value: value ?? null });
      if (text.length > MAX_RESULT_CHARS) return null;
      return this.encryption.encrypt(text);
    } catch (error) {
      this.logger.warn(`Could not keep a command's answer: ${String(error)}`);
      return null;
    }
  }

  openResult(
    sealed: string | null | undefined,
  ): { value: unknown } | undefined {
    if (!sealed) return undefined;
    try {
      return JSON.parse(this.encryption.decrypt(sealed)) as { value: unknown };
    } catch {
      return undefined;
    }
  }
}
