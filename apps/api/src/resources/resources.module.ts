import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GateTotalsClient } from './gate-totals.client';
import { PlatformResourcesController } from './platform-resources.controller';
import { PlatformResourcesService } from './platform-resources.service';

@Module({
  imports: [AuthModule],
  controllers: [PlatformResourcesController],
  providers: [PlatformResourcesService, GateTotalsClient],
  exports: [GateTotalsClient],
})
export class ResourcesModule {}
