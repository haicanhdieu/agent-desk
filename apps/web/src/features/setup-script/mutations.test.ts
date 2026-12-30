import { PLUGIN_UNAVAILABLE_PROBLEM_TYPE } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { describe, expect, it } from 'vitest';
import { isStaleSetupScript } from './mutations';

const conflict = (type: string) => new ApiError({ status: 409, title: 'Conflict', type });

describe('isStaleSetupScript', () => {
  it('is a 409 of the script, not of a turned off agent plugin', () => {
    expect(isStaleSetupScript(conflict('about:blank'))).toBe(true);
    expect(isStaleSetupScript(conflict(PLUGIN_UNAVAILABLE_PROBLEM_TYPE))).toBe(false);
    expect(isStaleSetupScript(conflict(`urn:agentdesk:problem:${PLUGIN_UNAVAILABLE_PROBLEM_TYPE}`))).toBe(false);
  });
});
