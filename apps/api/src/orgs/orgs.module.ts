import { Module } from '@nestjs/common';
import { systemClock } from '@agentdesk/core';
import { AuthModule } from '../auth/auth.module';
import { CLOCK } from '../common/clock';
import { ChecklistController } from './checklist.controller';
import { ChecklistService } from './checklist.service';
import { OrgsController } from './orgs.controller';
import { OrgsService } from './orgs.service';
import { PlatformOrgsController } from './platform-orgs.controller';
import { SecretPolicyController } from './secret-policy.controller';
import { SecretPolicyService } from './secret-policy.service';

@Module({
  imports: [AuthModule],
  controllers: [PlatformOrgsController, ChecklistController, OrgsController, SecretPolicyController],
  providers: [OrgsService, ChecklistService, SecretPolicyService, { provide: CLOCK, useValue: systemClock }],
  exports: [OrgsService, SecretPolicyService],
})
export class OrgsModule {}
