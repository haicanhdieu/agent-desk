import { z } from 'zod';
import { Provider } from '../enums';
import { Id, Timestamp } from './common';

/** One external account a user has linked; a user may link several per provider. */
export const LinkedAccountDto = z.object({
  id: Id,
  login: z.string(),
  linkedAt: Timestamp,
});
export type LinkedAccountDto = z.infer<typeof LinkedAccountDto>;

/** Per provider: the user's linked accounts and the projects that need one of them. */
export const LinkedAccountsDto = z.array(
  z.object({
    provider: Provider,
    accounts: z.array(LinkedAccountDto),
    neededBy: z.array(z.object({ projectId: Id, projectName: z.string(), orgSlug: z.string() })),
  }),
);
export type LinkedAccountsDto = z.infer<typeof LinkedAccountsDto>;

export const LinkStartResponse = z.object({ url: z.string() });
export type LinkStartResponse = z.infer<typeof LinkStartResponse>;

/** Outcome of a link attempt, carried as a query param on the Profile return. */
export const LinkResult = z.enum(['linked', 'already_yours', 'linked_to_other', 'failed']);
export type LinkResult = z.infer<typeof LinkResult>;
