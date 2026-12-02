import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class StartCaRotationDto {
  @ApiProperty({
    description:
      'The new CA public key, one OpenSSH line. The CLI generates the pair and keeps the private half until the promotion.',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  publicKey: string;
}

export class PromoteCaRotationDto {
  @ApiProperty({
    description:
      'The new CA private key, in OpenSSH format. Accepted only once every node trusts the new public key.',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(16384)
  privateKey: string;
}
