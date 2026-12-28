import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Request,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Request as HttpRequest } from 'express';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { actorFromRequest } from '../auth/utils/actor.util';
import {
  CreateOperatorDto,
  NamedDto,
  OperatorDto,
  OperatorOptionsDto,
  OperatorRunDto,
  OperatorRunsQueryDto,
  RunOperatorDto,
  UpdateOperatorDto,
} from './dto/operator.dto';
import { OperatorsService } from './operators.service';

type OperatorsRequest = HttpRequest & { user: AuthenticatedUser };

export const OPERATORS_FOR_PEOPLE_CODE = 'OPERATORS_ARE_SET_UP_BY_PEOPLE';

/**
 * The caller's own Operators. An agent may read them; making one, changing one
 * or setting one to work is giving powers away, which only a person does.
 */
@ApiTags('Operators')
@ApiBearerAuth()
@Controller('operators')
export class OperatorsController {
  constructor(
    private readonly operators: OperatorsService,
    private readonly access: ApplicationAccessService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Your Operators, and what each may do' })
  @ApiOkResponse({ type: [OperatorDto] })
  list(@Request() req: OperatorsRequest): Promise<OperatorDto[]> {
    return this.operators.list(req.user);
  }

  @Get('options')
  @ApiOperation({ summary: 'What an Operator can be given, and its limits' })
  @ApiOkResponse({ type: OperatorOptionsDto })
  options(): OperatorOptionsDto {
    return this.operators.options();
  }

  @Get('runs')
  @ApiOperation({ summary: 'What your Operators looked at, last first' })
  @ApiOkResponse({ type: [OperatorRunDto] })
  runs(
    @Request() req: OperatorsRequest,
    @Query() query: OperatorRunsQueryDto,
  ): Promise<OperatorRunDto[]> {
    return this.operators.listRuns(req.user, query);
  }

  @Get('runs/:id')
  @ApiOperation({
    summary:
      'One run: what started it, what it read, what it concluded, what it asked for and what became of it',
  })
  @ApiOkResponse({ type: OperatorRunDto })
  oneRun(
    @Request() req: OperatorsRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<OperatorRunDto> {
    return this.operators.runOf(req.user, id);
  }

  @Get(':id/applications')
  @ApiOperation({
    summary: 'The applications it looks after, those of its projects included',
  })
  @ApiOkResponse({ type: [NamedDto] })
  applications(
    @Request() req: OperatorsRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<NamedDto[]> {
    return this.operators.applicationsOf(req.user, id);
  }

  @Post()
  @ApiOperation({ summary: 'Set up an Operator' })
  @ApiCreatedResponse({ type: OperatorDto })
  async create(
    @Request() req: OperatorsRequest,
    @Body() dto: CreateOperatorDto,
  ): Promise<OperatorDto> {
    return this.operators.create(await this.owner(req), dto);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Change an Operator' })
  @ApiOkResponse({ type: OperatorDto })
  async update(
    @Request() req: OperatorsRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateOperatorDto,
  ): Promise<OperatorDto> {
    return this.operators.update(await this.owner(req), id, dto);
  }

  @Post(':id/suspend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Stop it: nothing new starts, what waits is cancelled, what it asked for is withdrawn',
  })
  @ApiOkResponse({ type: OperatorDto })
  async suspend(
    @Request() req: OperatorsRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<OperatorDto> {
    return this.operators.suspend(this.person(req), id);
  }

  @Post(':id/resume')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Let it work again, from what happens next' })
  @ApiOkResponse({ type: OperatorDto })
  async resume(
    @Request() req: OperatorsRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<OperatorDto> {
    return this.operators.resume(await this.owner(req), id);
  }

  @Post(':id/run')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Have it look at one of its applications now' })
  @ApiOkResponse({ type: OperatorRunDto })
  async run(
    @Request() req: OperatorsRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RunOperatorDto,
  ): Promise<OperatorRunDto> {
    return this.operators.run(await this.owner(req), id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Delete it with its runs. The activity log keeps the changes it asked for',
  })
  @ApiNoContentResponse()
  async remove(
    @Request() req: OperatorsRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    await this.operators.remove(this.person(req), id);
  }

  private person(req: OperatorsRequest): AuthenticatedUser {
    const { kind } = actorFromRequest(
      req as unknown as Parameters<typeof actorFromRequest>[0],
    );
    const { applicationIds, projectIds } = req.user;
    // A key kept to some applications could otherwise make one that reaches more.
    if (kind === 'agent' || applicationIds?.length || projectIds?.length) {
      throw new ForbiddenException({
        statusCode: 403,
        code: OPERATORS_FOR_PEOPLE_CODE,
        message:
          'An Operator is set up, changed and started by a person. An agent can read what it did.',
      });
    }
    return req.user;
  }

  private async owner(req: OperatorsRequest): Promise<AuthenticatedUser> {
    const person = this.person(req);
    if (await this.access.isSandboxGuest(person)) {
      throw new ForbiddenException('Operators are not part of this space.');
    }
    return person;
  }
}
