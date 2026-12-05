import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class ApiDomainSyncResultDto {
  @ApiProperty({ description: 'FQDN resolved for flui-api' })
  apiDomain: string;

  @ApiProperty({ description: 'FQDN resolved for flui-web' })
  webDomain: string;

  @ApiProperty({ description: 'FQDN resolved for zitadel (auth issuer)' })
  authDomain: string;

  @ApiProperty({
    description: 'Whether flui-secrets was patched with the new values',
  })
  secretsPatched: boolean;

  @ApiProperty({
    description:
      'Whether flui-api-config ConfigMap was updated with the new OIDC_ISSUER',
  })
  configMapPatched: boolean;

  @ApiProperty({
    description: 'Whether the flui-api deployment restart was triggered',
  })
  deploymentRestarted: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Whether the master file the cluster recreates its configuration from names the same addresses',
  })
  survivesRestart: boolean;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiPropertyOptional({
    description:
      'Why that file still holds the previous addresses, when it does',
  })
  survivesRestartReason?: string;
}
