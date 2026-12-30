import { setTimeout as sleep } from 'node:timers/promises';
import { Injectable, Logger } from '@nestjs/common';
import { AccessService } from '../../../access/services/access.service';
import { NativeSSHConnectionService } from '../../../terminal/services/native-ssh-connection.service';
import {
  FIRST_SCRIPT_STARTED,
  FIRST_SCRIPT_COMMAND,
  firstScriptInput,
} from '../utils/first-script.util';

const COMMAND_LIMIT_MS = 180_000;

/**
 * Hands a new server its first script over SSH, for the providers that take
 * none when the server is made.
 */
@Injectable()
export class FirstScriptService {
  private readonly logger = new Logger(FirstScriptService.name);
  protected answerLimitMs = 5 * 60_000;
  protected pauseMs = 5_000;

  constructor(
    private readonly access: AccessService,
    private readonly ssh: NativeSSHConnectionService,
  ) {}

  async start(server: {
    name: string;
    host?: string;
    user: string;
    keyId?: string;
    script: string;
  }): Promise<void> {
    if (!server.host || !server.keyId) {
      throw new Error(
        `${server.name} has no address or no key, so Flui cannot prepare it.`,
      );
    }
    const key = await this.access.getPrivateKey('system', server.keyId);
    const input = firstScriptInput(server.script);
    const deadline = Date.now() + this.answerLimitMs;
    for (;;) {
      try {
        const said = await this.ssh.execCommand(
          server.host,
          server.user,
          key,
          FIRST_SCRIPT_COMMAND,
          COMMAND_LIMIT_MS,
          { input },
        );
        if (!said.includes(FIRST_SCRIPT_STARTED)) {
          throw new Error('its first script did not start');
        }
        this.logger.log(`${server.name} is being prepared over SSH`);
        return;
      } catch (error) {
        if (Date.now() >= deadline) {
          throw new Error(
            `Flui could not prepare ${server.name} at ${server.host} over SSH: ${(error as Error).message}. The server has to be on a network this installation can reach.`,
          );
        }
        await sleep(this.pauseMs);
      }
    }
  }
}
