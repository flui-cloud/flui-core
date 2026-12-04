import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class WebDomainSyncResultDto {
  @ApiProperty({ description: 'FQDN used as apiBaseUrl in flui-web-config' })
  apiDomain: string;

  @ApiProperty({
    description:
      'FQDN of the auth issuer (Zitadel) used to set oidcIssuer in flui-web-config when authMode is oidc; empty in local mode',
  })
  authDomain: string;

  @ApiProperty({
    description: 'Whether the flui-web-config ConfigMap was updated',
  })
  configMapUpdated: boolean;

  @ApiProperty({
    description: 'Whether the flui-web deployment restart was triggered',
  })
  deploymentRestarted: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Whether the manifest the cluster recreates flui-web-config from at every restart carries the same configuration',
  })
  survivesRestart: boolean;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiPropertyOptional({
    description:
      'Why that manifest still holds the previous configuration, when it does',
  })
  survivesRestartReason?: string;
}
