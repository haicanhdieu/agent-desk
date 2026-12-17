import { describe, expect, it } from 'vitest';
import { expectConformingUsageMapper } from '../../../../images/runner/test/usage-conformance';
import { mapUsage as opencodeMap } from '../transcript.mjs';

describe('opencode usage', () => {
  it('the OpenCode mapper gives the same buckets and carries reasoning', () => {
    const opencodeStyle = {
      id: 'msg_o',
      type: 'assistant',
      time: { created: 1, completed: 2 },
      model: { id: 'org/model-b' },
      tokens: { input: 2048, output: 200, reasoning: 300, cache: { read: 1800, write: 248 } },
    };
    expectConformingUsageMapper((raw) => opencodeMap(raw, 'ses_1'), { subsetStyle: opencodeStyle });
  });

  it('the OpenCode mapper gives the same buckets for a message of a subagent session, with its own id', () => {
    const child = {
      id: 'msg_o',
      type: 'assistant',
      time: { created: 1, completed: 2 },
      model: { id: 'org/model-b' },
      tokens: { input: 2048, output: 200, reasoning: 300, cache: { read: 1800, write: 248 } },
    };
    expectConformingUsageMapper((raw) => opencodeMap(raw, 'ses_child'), { subsetStyle: child });
    expect(opencodeMap(child, 'ses_child')?.id).toBe('ses_child:msg_o');
    expect(opencodeMap(child, 'ses_child')?.id).not.toBe(opencodeMap(child, 'ses_1')?.id);
  });
});
