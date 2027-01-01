import { ApiProperty } from '@nestjs/swagger';

/**
 * DTO for control cluster endpoints
 */
export class ObservabilityEndpointsDto {
  @ApiProperty({
    description: 'Prometheus endpoint URL',
    example: 'http://prometheus.flui.cloud',
  })
  prometheus: string;

  @ApiProperty({
    description: 'Loki endpoint URL',
    example: 'http://loki.flui.cloud',
  })
  loki: string;

  @ApiProperty({
    description: 'PostgreSQL endpoint URL',
    example: 'postgresql://fluicloud:***@localhost:5432 (kubectl port-forward)',
    required: false,
  })
  postgres?: string;

  @ApiProperty({
    description: 'Redis endpoint URL',
    example: 'redis://:***@localhost:6379 (kubectl port-forward)',
    required: false,
  })
  redis?: string;

  @ApiProperty({
    description: 'Flui API endpoint URL',
    example: 'http://api.flui.cloud',
    required: false,
  })
  fluiApi?: string;
}
