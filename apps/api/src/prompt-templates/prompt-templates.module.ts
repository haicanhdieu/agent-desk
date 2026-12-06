import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PromptPreviewsController } from './prompt-previews.controller';
import { PromptTemplatesController } from './prompt-templates.controller';
import { PromptTemplatesService } from './prompt-templates.service';

@Module({
  imports: [AuthModule],
  controllers: [PromptTemplatesController, PromptPreviewsController],
  providers: [PromptTemplatesService],
})
export class PromptTemplatesModule {}
