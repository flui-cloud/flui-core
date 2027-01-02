import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { InferenceConnectionDto } from '../dto/inference-connection.dto';
import { ConnectModelOfferDto, ModelOfferDto } from '../dto/model-offer.dto';
import { ModelOffersService } from '../services/model-offers.service';

@ApiTags('Inference')
@Controller('inference/offers')
@ApiBearerAuth()
export class ModelOffersController {
  constructor(private readonly offers: ModelOffersService) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.INTEGRATION_MANAGE)
  @ApiOperation({
    summary: 'List the models providers host, paid by use',
    description:
      'None is used until somebody connects it with a key made for the models. The account the servers are on is not needed.',
  })
  @ApiResponse({ status: 200, type: [ModelOfferDto] })
  async list(): Promise<ModelOfferDto[]> {
    return this.offers.list();
  }

  @Post(':provider/connect')
  @RequirePermission(IAM_PERMISSION.INTEGRATION_MANAGE)
  @ApiOperation({
    summary: "Connect a provider's models for the whole installation",
    description:
      'The key is tried first and kept only if the provider accepts it. What comes back is an ordinary inference connection.',
  })
  @ApiResponse({ status: 201, type: InferenceConnectionDto })
  async connect(
    @Param('provider') provider: string,
    @Body() dto: ConnectModelOfferDto,
  ): Promise<InferenceConnectionDto> {
    return this.offers.connect(provider, dto);
  }
}
