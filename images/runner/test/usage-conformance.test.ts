import { describe, expect, it } from 'vitest';
import { mapUsage as claudeMap } from '../../../plugins/claude-agent/runner/transcript.mjs';
import { mapUsage as opencodeMap } from '../../../plugins/opencode-agent/runner/transcript.mjs';
import { mapUsage as stubMap } from './stubs/subset-usage-agent.mjs';
import { expectConformingUsageMapper, usageCost } from '../../../packages/plugin-sdk/src/testkit/usage-conformance';

const claudeStyle = {
  type: 'assistant',
  requestId: 'req_c',
  message: {
    id: 'msg_c',
    model: 'claude-sonnet-5-5',
    usage: {
      input_tokens: 2048,
      cache_read_input_tokens: 1800,
      cache_creation_input_tokens: 248,
      cache_creation: { ephemeral_5m_input_tokens: 248, ephemeral_1h_input_tokens: 0 },
      output_tokens: 500,
    },
  },
};
const subsetStyle = {
  id: 'call_s',
  model: 'other-model',
  usage: {
    input_tokens: 4096,
    cached_input_tokens: 1800,
    cache_write_tokens: 248,
    output_tokens: 500,
    reasoning_tokens: 300,
  },
};

describe('usage mapper conformance', () => {
  it('Claude mapper gives the disjoint buckets', () => {
    expectConformingUsageMapper(claudeMap, { claudeStyle });
  });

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

  it('a subset-style agent mapper gives the same buckets and carries reasoning', () => {
    expectConformingUsageMapper(stubMap, { subsetStyle });
  });

  it('both cost the same at equal rates', () => {
    const a = expectConformingUsageMapper(claudeMap, { claudeStyle });
    const b = expectConformingUsageMapper(stubMap, { subsetStyle });
    expect(usageCost(a)).toBeCloseTo(usageCost(b), 12);
    expect(usageCost(a)).toBeGreaterThan(0);
  });
});
