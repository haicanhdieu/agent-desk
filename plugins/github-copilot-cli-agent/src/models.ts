/**
 * The names offered with a GitHub token, where no live list exists. From the design, not from the pinned CLI: whether a
 * Copilot plan allows one shows only at run time, and any other id can be typed. test/fixtures/spike.json records it.
 */
export const BUILTIN_MODELS: readonly { id: string; label: string }[] = [
  { id: 'claude-opus-5.5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5.5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5.5', label: 'Claude Haiku 5.5' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
];
