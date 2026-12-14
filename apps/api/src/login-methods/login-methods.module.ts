import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LoginMethodsController } from './login-methods.controller';
import { LoginMethodsService } from './login-methods.service';

/** Platform login methods. The first-run setup controller joins this module later and shares the service. */
@Module({
  imports: [AuthModule],
  controllers: [LoginMethodsController],
  providers: [LoginMethodsService],
  exports: [LoginMethodsService],
})
export class LoginMethodsModule {}
