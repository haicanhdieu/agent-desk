import { Module } from '@nestjs/common';
import { OrgsModule } from '../orgs/orgs.module';
import { SkillsService } from '../skills/skills.service';
import { PluginsController } from './plugins.controller';
import { PluginsService } from './plugins.service';
import { ProjectEnvController } from './project-env.controller';
import { ProjectEnvService } from './project-env.service';
import { ProjectSecretPolicyController } from './project-secret-policy.controller';
import { SetupScriptController } from './setup-script.controller';
import { SetupScriptService } from './setup-script.service';
import { SetupTestStream } from './setup-test-stream';
import { SetupTestsController } from './setup-tests.controller';
import { SetupTestsService } from './setup-tests.service';

@Module({
  imports: [OrgsModule],
  controllers: [
    SetupScriptController,
    ProjectEnvController,
    SetupTestsController,
    PluginsController,
    ProjectSecretPolicyController,
  ],
  // SkillsService is stateless; it is listed here for its project -> code host lookup.
  providers: [SetupScriptService, ProjectEnvService, SetupTestsService, SetupTestStream, PluginsService, SkillsService],
  exports: [SetupScriptService, SetupTestsService],
})
export class SetupModule {}
