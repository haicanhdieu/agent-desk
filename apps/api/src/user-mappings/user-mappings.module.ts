import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { UserMappingsController } from './user-mappings.controller';
import { UserMappingsService } from './user-mappings.service';

@Module({
  imports: [AuthModule],
  controllers: [UserMappingsController],
  providers: [UserMappingsService],
})
export class UserMappingsModule {}
