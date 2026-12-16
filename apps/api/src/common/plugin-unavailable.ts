import { ConflictException } from '@nestjs/common';
import { PLUGIN_UNAVAILABLE_PROBLEM_TYPE } from '@agentdesk/contracts';

/** 409: the plugin this request needs is turned off or not installed. Callers may give a more specific detail. */
export class PluginUnavailableException extends ConflictException {
  readonly problemType = PLUGIN_UNAVAILABLE_PROBLEM_TYPE;
  constructor(detail = 'This plugin is disabled. Ask an administrator to enable it, then try again.') {
    super({ type: PLUGIN_UNAVAILABLE_PROBLEM_TYPE, title: 'Plugin unavailable', message: detail, detail });
  }
}
