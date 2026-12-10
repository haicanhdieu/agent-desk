import { ConflictException } from '@nestjs/common';
import { NO_REPOSITORY_PROBLEM_TYPE } from '@agentdesk/contracts';

/** 409 for anything that needs a repository on a project that has none (BR-43). */
export class NoRepositoryException extends ConflictException {
  readonly problemType = NO_REPOSITORY_PROBLEM_TYPE;
  constructor() {
    const detail = 'no repository connected';
    super({ type: NO_REPOSITORY_PROBLEM_TYPE, title: detail, message: detail, detail });
  }
}
