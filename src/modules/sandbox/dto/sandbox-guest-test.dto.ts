import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class SandboxTestGuestDto {
  @ApiProperty({ example: '6f1c2a8e-1d3b-4f5a-9c7e-2b8d4e6f0a1c' })
  userId: string;

  @ApiProperty({ example: '339012345678901234' })
  idpUserId: string;

  @ApiProperty({ example: 'guest-test-1a2b3c4d' })
  username: string;

  @ApiProperty({ example: 'guest-test-1a2b3c4d@guests.invalid' })
  email: string;

  @Sensitivity(Sensitivity.CREDENTIAL, { conditional: true })
  @ApiProperty({
    description:
      'The password to sign in with at the identity provider, from a browser. Shown once.',
  })
  password: string;

  @Sensitivity(Sensitivity.CREDENTIAL, { conditional: true })
  @ApiProperty({
    description:
      'A key that acts as the guest, for the CLI and the agent. Shown once; it expires after a day.',
  })
  apiKey: string;

  @ApiProperty({
    example: [
      'apps:look',
      'apps:change',
      'apps:destroy',
      'observability:look',
      'backups:look',
      'backups:change',
    ],
  })
  groups: string[];

  @ApiProperty({
    description:
      'Whether the guest’s trial is marked invited, so it may deploy while new areas are paused. False when trials are off.',
  })
  invited: boolean;
}
