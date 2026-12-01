import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GateAllocationClient } from './gate-allocation.client';
import { GateTotalsClient } from './gate-totals.client';
import { OrgResourcesController } from './org-resources.controller';
import { OrgResourcesService } from './org-resources.service';
import { PlatformResourcesController } from './platform-resources.controller';
import { PlatformResourcesService } from './platform-resources.service';

@Module({
  imports: [AuthModule],
  controllers: [PlatformResourcesController, OrgResourcesController],
  providers: [PlatformResourcesService, OrgResourcesService, GateTotalsClient, GateAllocationClient],
  exports: [GateTotalsClient],
})
export class ResourcesModule {}
