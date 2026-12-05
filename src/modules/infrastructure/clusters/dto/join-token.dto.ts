import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';

export class IssueJoinTokenDto {
  @ApiPropertyOptional({
    description:
      'Address the new node uses to reach the master k3s API. Defaults to the cluster master IP.',
  })
  @IsOptional()
  @IsString()
  masterIp?: string;

  @ApiPropertyOptional({
    description:
      'CIDR of the private network the nodes share (the host firewall must allow it for node-to-node k3s traffic). Defaults to the network Flui built for the cluster; without one, to the /24 of a private master address, never of a public one.',
  })
  @IsOptional()
  @IsString()
  nodeNetwork?: string;

  @ApiPropertyOptional({
    description:
      'Address of the machine that will join, where Flui reaches it over SSH afterwards. Defaults to the address it reports.',
  })
  @IsOptional()
  @IsString()
  host?: string;
}

export class IssuedJoinTokenResponseDto {
  @ApiProperty({
    description: 'Opaque single-use token (also embedded in command)',
  })
  token: string;

  @ApiProperty({ description: 'One-liner to run as root on the new host' })
  command: string;

  @ApiProperty({ description: 'Token expiry (ISO 8601)' })
  expiresAt: string;

  @ApiProperty()
  masterIp: string;

  @ApiPropertyOptional()
  nodeNetwork?: string;

  @ApiProperty({ description: 'k3s node name that will be registered' })
  serverName: string;
}

export class CompleteJoinDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  serverName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  privateIp?: string;
}

export class ByosMasterInstallCommandDto {
  @ApiProperty({
    description:
      'One-liner to run as root on the server; it retries while the creation prepares the install',
  })
  command: string;

  @ApiProperty({ description: 'Token expiry (ISO 8601)' })
  expiresAt: string;

  @ApiProperty({
    nullable: true,
    type: String,
    description: 'The server the cluster was created for',
  })
  host: string | null;

  @ApiProperty({ description: 'Name the machine is registered under' })
  serverName: string;
}
