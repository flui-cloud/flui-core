import { Injectable, Logger } from '@nestjs/common';
import { utils } from 'ssh2';
import { SSHKeyPair } from '../interfaces/ssh-key.interface';
import { createHash } from 'node:crypto';

const ED25519_BLOB_BYTES = 51;
const MAX_ATTEMPTS = 10;

@Injectable()
export class SSHKeyGeneratorService {
  private readonly logger = new Logger(SSHKeyGeneratorService.name);

  /**
   * `ssh2` drops a leading zero byte of an ed25519 public key, so about one key
   * in 256 comes out short and every server and provider refuses it.
   */
  async generateKeyPair(
    type: 'ed25519' | 'rsa' = 'ed25519',
  ): Promise<SSHKeyPair> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const keys = await this.generate(type);
      if (type === 'ed25519' && !this.isWholeEd25519(keys.public)) continue;

      const fingerprint = this.generateFingerprint(keys.public);
      this.logger.debug(`Generated SSH key | fingerprint: ${fingerprint}`);
      return {
        publicKey: keys.public,
        privateKey: keys.private,
        fingerprint,
      };
    }
    throw new Error('Failed to generate SSH key pair: every key was malformed');
  }

  private generate(
    type: 'ed25519' | 'rsa',
  ): Promise<{ public: string; private: string }> {
    const options = type === 'rsa' ? { bits: 4096 } : undefined;
    return new Promise((resolve, reject) => {
      utils.generateKeyPair(type, options, (err, keys) => {
        if (err) {
          reject(new Error(`Failed to generate SSH key pair: ${err.message}`));
          return;
        }
        resolve(keys);
      });
    });
  }

  private isWholeEd25519(publicKey: string): boolean {
    const blob = Buffer.from(publicKey.split(' ')[1] ?? '', 'base64');
    return blob.length === ED25519_BLOB_BYTES;
  }

  private generateFingerprint(publicKey: string): string {
    const parts = publicKey.split(' ');
    if (parts.length < 2) {
      throw new Error('Invalid public key format');
    }

    const keyData = parts[1];

    const hash = createHash('sha256')
      .update(Buffer.from(keyData, 'base64'))
      .digest('base64');

    return `SHA256:${hash}`;
  }
}
