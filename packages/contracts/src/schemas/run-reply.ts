import { z } from 'zod';

/**
 * An answer to a waiting agent, taken from a ticket comment. `text` is untrusted and has no length cap of ours: the ticket
 * source bounds it. It is never stored in Postgres; it travels as a workflow update argument and in the pod env only.
 */
export const RunReply = z.object({
  text: z.string().refine((v) => v.trim().length > 0, { message: 'text must not be empty' }),
  commentId: z.string().min(1),
  login: z.string().min(1),
});
export type RunReply = z.infer<typeof RunReply>;
