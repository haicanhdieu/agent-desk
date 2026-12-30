/**
 * The pinned CLI's own valid-model list (gemini-cli 0.74.1, config/models.js) without previews: the names offered when
 * no live list exists. test/fixtures/spike.json records where they come from.
 */
export const BUILTIN_MODELS: readonly { id: string; label: string }[] = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
  { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite' },
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite' },
  { id: 'gemini-3-flash', label: 'Gemini 3 Flash' },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  { id: 'gemma-4-31b-it', label: 'Gemma 4 31B' },
  { id: 'gemma-4-26b-a4b-it', label: 'Gemma 4 26B A4B' },
];
