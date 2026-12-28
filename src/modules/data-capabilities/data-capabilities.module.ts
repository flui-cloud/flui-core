import { Module } from '@nestjs/common';
import { ApplicationsModule } from '../applications/applications.module';
import { DataCapabilitiesController } from './data-capabilities.controller';
import { DataCapabilitiesService } from './data-capabilities.service';

@Module({
  imports: [ApplicationsModule],
  controllers: [DataCapabilitiesController],
  providers: [DataCapabilitiesService],
  exports: [DataCapabilitiesService],
})
export class DataCapabilitiesModule {}
