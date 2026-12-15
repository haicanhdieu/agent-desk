import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LoginMethodsController } from './login-methods.controller';
import { LoginMethodsService } from './login-methods.service';
import { LoginSetupController } from './login-setup.controller';

/** Platform login methods: the admin routes and the code-guarded first-run setup routes share one service. */
@Module({
  imports: [AuthModule],
  controllers: [LoginMethodsController, LoginSetupController],
  providers: [LoginMethodsService],
  exports: [LoginMethodsService],
})
export class LoginMethodsModule {}
