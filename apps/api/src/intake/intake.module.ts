import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { FakeAuthorizeController } from '../dev/fake-authorize.controller';
import { FakeInstallController } from '../dev/fake-install.controller';
import { FakeController } from '../dev/fake.controller';
import { IntakeService } from './intake.service';
import { WebhooksController } from './webhooks.controller';

@Module({
  imports: [AuthModule],
  controllers: [WebhooksController, FakeController, FakeAuthorizeController, FakeInstallController],
  providers: [IntakeService],
  exports: [IntakeService],
})
export class IntakeModule {}
