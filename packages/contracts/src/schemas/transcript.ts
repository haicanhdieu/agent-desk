import { z } from 'zod';
import { Timestamp } from './common';

export const TRANSCRIPT_TEXT_MAX_BYTES = 8000;
export const TRANSCRIPT_WIRE_MAX_BASE64 = 12000;
export const TRANSCRIPT_ENTRY_CAP = 20000;
/** Largest `moreLines` a line may claim (the column is a 4-byte integer). */
export const TRANSCRIPT_MORE_LINES_MAX = 1_000_000_000;
export const TRANSCRIPT_NOTE_MAX = 200;
export const TRANSCRIPT_LIMIT_NOTICE = 'Transcript limit reached; later messages were not saved';

/** Subagent entries have their own cap of the same size, so a run with many subagents never crowds out its main thread. */
export const TRANSCRIPT_SUBAGENT_LIMIT_NOTICE = 'Transcript limit reached; later subagent messages were not saved';

/** `result` is what a tool call gave back, as much of it as the agent's CLI shows. */
export const TranscriptKind = z.enum(['user', 'agent', 'tool', 'result', 'notice']);
export type TranscriptKind = z.infer<typeof TranscriptKind>;

/** How a result's text is laid out: `diff` is unified-diff hunks (`@@ -1,2 +1,3 @@`), one or more files. */
export const TranscriptFormat = z.enum(['diff']);
export type TranscriptFormat = z.infer<typeof TranscriptFormat>;

/** An entry id or a call id: the characters every agent CLI's own ids are reduced to. */
const TranscriptId = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);

/** One entry of the agent-neutral transcript wire line (`agentdesk: transcript <base64 JSON>`). */
export const TranscriptWireEntry = z
  .object({
    id: TranscriptId,
    at: Timestamp.optional(),
    kind: TranscriptKind,
    text: z.string().refine((s) => new TextEncoder().encode(s).length <= TRANSCRIPT_TEXT_MAX_BYTES, {
      message: `text must be at most ${TRANSCRIPT_TEXT_MAX_BYTES} UTF-8 bytes`,
    }),
    tool: z.string().min(1).max(64).optional(),
    truncated: z.boolean().optional(),
    /** The tool call this entry is (`tool`) or answers (`result`). */
    call: TranscriptId.optional(),
    /** Set on every entry of a subagent's own thread: the call that started the subagent. */
    parent: TranscriptId.optional(),
    /** `result` only: the call failed. */
    failed: z.boolean().optional(),
    /** `result` only: how the text is laid out; plain text when absent. */
    format: TranscriptFormat.optional(),
    /** `result` only: lines of the output that were not sent. */
    moreLines: z.number().int().min(1).max(TRANSCRIPT_MORE_LINES_MAX).optional(),
    /** `result` only: the line the CLI prints after the output, such as the exit code and how long it took. */
    note: z.string().min(1).max(TRANSCRIPT_NOTE_MAX).optional(),
  })
  .superRefine((entry, ctx) => {
    const only = (field: keyof typeof entry, kinds: TranscriptKind[]) => {
      if (entry[field] !== undefined && !kinds.includes(entry.kind)) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} is only allowed for kind ${kinds.join(' or ')}`,
        });
      }
    };
    only('tool', ['tool']);
    only('call', ['tool', 'result']);
    only('failed', ['result']);
    only('format', ['result']);
    only('moreLines', ['result']);
    only('note', ['result']);
  });
export type TranscriptWireEntry = z.infer<typeof TranscriptWireEntry>;

export const RunTranscriptEntryDto = z.object({
  seq: z.number().int(),
  at: Timestamp,
  kind: TranscriptKind,
  tool: z.string().nullable(),
  text: z.string(),
  truncated: z.boolean(),
  /** The tool call of a `tool` or `result` entry; null on entries saved before calls had ids. */
  callId: z.string().nullable(),
  failed: z.boolean(),
  format: TranscriptFormat.nullable(),
  /** Lines of a result that were not saved. */
  moreLines: z.number().int().nullable(),
  note: z.string().nullable(),
  /** Entries, results not counted, in the thread of the subagent this call started (read with `parent`); 0 for every other entry. */
  subagentEntries: z.number().int().min(0),
});
export type RunTranscriptEntryDto = z.infer<typeof RunTranscriptEntryDto>;

/** Without `parent`: the main thread. With it: the thread of the subagent that call started. */
export const RunTranscriptQuery = z.object({
  parent: TranscriptId.optional(),
  before: z.coerce.number().int().min(1).max(2147483647).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type RunTranscriptQuery = z.infer<typeof RunTranscriptQuery>;

export const RunTranscriptResponse = z.object({
  items: z.array(RunTranscriptEntryDto),
  nextBefore: z.number().int().nullable(),
});
export type RunTranscriptResponse = z.infer<typeof RunTranscriptResponse>;
