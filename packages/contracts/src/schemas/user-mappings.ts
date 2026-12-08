import { z } from 'zod';
import { Id, Timestamp } from './common';
import { pageOf } from './page';

/** A provider user an org member is mapped to. `label` is the provider login, set by the server. */
export const UserMappingDto = z.object({
  id: Id,
  connectionId: Id,
  providerUserId: z.string().min(1).max(255),
  label: z.string(),
  userId: z.string(),
  user: z.object({ name: z.string(), handle: z.string().nullable() }),
  createdAt: Timestamp,
});
export type UserMappingDto = z.infer<typeof UserMappingDto>;

export const UserMappingsPage = pageOf(UserMappingDto);
export type UserMappingsPage = z.infer<typeof UserMappingsPage>;

/** `label` is never sent: the server reads it from the provider. */
export const CreateUserMappingRequest = z
  .object({
    providerUserId: z.string().min(1).max(255),
    userId: z.string().min(1),
  })
  .strict();
export type CreateUserMappingRequest = z.infer<typeof CreateUserMappingRequest>;

export const ProviderUserDto = z.object({
  providerUserId: z.string().min(1).max(255),
  login: z.string(),
  displayName: z.string(),
});
export type ProviderUserDto = z.infer<typeof ProviderUserDto>;

export const ProviderUsersQuery = z.object({ search: z.string().max(255).optional() });
export type ProviderUsersQuery = z.infer<typeof ProviderUsersQuery>;

/** At most 50 items, not paged. */
export const ProviderUsersResponse = z.object({ items: z.array(ProviderUserDto) });
export type ProviderUsersResponse = z.infer<typeof ProviderUsersResponse>;
