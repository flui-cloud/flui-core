import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { Sensitivity } from '../mask/decorators/sensitivity.decorator';

export class SshKeyDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'The key type, as its line starts.' })
  type: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'SHA256 fingerprint, as `ssh-keygen -l` prints it.',
  })
  fingerprint: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiPropertyOptional({
    description: 'The label at the end of the key line.',
  })
  comment?: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'False when the line only lets the key run one fixed command, as cloud images do for root.',
  })
  usable: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    format: 'date-time',
    description:
      'The last time this key logged in to the account in the past week, as the server’s SSH log records it. Absent when it has not, or the log does not say.',
  })
  lastLogin?: string;
}

export class SshAccessNodeDto {
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty({ description: 'The server, as `flui ssh` names it.' })
  name: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ format: 'uuid', description: 'The node of the cluster.' })
  nodeId: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiPropertyOptional({
    description:
      'The address SSH answers on: with `user` and `port`, what a person logs in to with their own key.',
  })
  address?: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({ description: 'The SSH port.' })
  port?: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    description:
      'The login account the personal keys are for, the one Flui logs in as.',
  })
  user?: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'Whether Flui read the server’s SSH settings.',
  })
  reachable: boolean;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiPropertyOptional({
    description: 'Why the settings could not be read.',
  })
  problem?: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: ['on', 'off', 'unknown'],
    description:
      'Whether SSH accepts a password, as the server’s SSH resolves its own configuration.',
  })
  passwordLogin: 'on' | 'off' | 'unknown';

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: ['password', 'keys', 'off', 'unknown'],
    description: 'How root may log in over SSH.',
  })
  rootLogin: 'password' | 'keys' | 'off' | 'unknown';

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Whether the rule Flui writes when password login is turned off is on the server.',
  })
  fluiRule: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: [SshKeyDto],
    description:
      'The keys the login account accepts. Flui’s own certificates are not among them.',
  })
  personalKeys: SshKeyDto[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    enum: ['flui-only', 'everyone'],
    description:
      'On a server the person brought, who reaches its SSH right now, per its live firewall: only Flui’s control, or everyone. Absent when Flui could not read the server, and on servers Flui bought, whose provider firewall decides.',
  })
  sshFrom?: 'flui-only' | 'everyone';
}

export class SshAccessViewDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ format: 'uuid' })
  clusterId: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'Servers the person brought, rather than ones Flui bought.',
  })
  ownServers: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: ['on', 'off', 'mixed', 'unknown'],
    description: 'Password login across the cluster’s servers.',
  })
  passwordLogin: 'on' | 'off' | 'mixed' | 'unknown';

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty({
    type: [String],
    description:
      'Servers Flui read that accept no personal key: only Flui and the provider console get in there once password login is off.',
  })
  withoutPersonalKey: string[];

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty({
    type: [String],
    description:
      'Servers whose SSH answers everyone and accept a personal key, where none has logged in during the past week: logging in once with the key, with passwords refused on the person’s side, proves it works before passwords go off.',
  })
  keyNotTried: string[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [SshAccessNodeDto] })
  nodes: SshAccessNodeDto[];
}

export class AddSshKeyDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'One public key, the line of a .pub file: `ssh-ed25519 AAAA… you@laptop`.',
  })
  @IsString()
  @MaxLength(16_384)
  publicKey: string;
}

export class SshPasswordLoginDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'False turns password login off on every server; true removes Flui’s rule, so each server’s own setting applies again.',
  })
  @IsBoolean()
  allowed: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    description:
      'Turn password login off even on servers that accept no personal key, leaving the provider console as the only way in when Flui cannot reach them.',
  })
  @IsOptional()
  @IsBoolean()
  withoutPersonalKey?: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    description:
      'Turn password login off even on servers where no personal key has logged in yet, so a key that does not work is found only once passwords are off.',
  })
  @IsOptional()
  @IsBoolean()
  withoutTriedKey?: boolean;
}

export class SshAccessChangeNodeDto {
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty()
  name: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: ['changed', 'unchanged', 'failed'] })
  outcome: 'changed' | 'unchanged' | 'failed';

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiPropertyOptional({ description: 'Why the change did not happen.' })
  problem?: string;
}

export class SshAccessChangeDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    description: 'The fingerprint of the key added, when one was.',
  })
  fingerprint?: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [SshAccessChangeNodeDto] })
  nodes: SshAccessChangeNodeDto[];
}
