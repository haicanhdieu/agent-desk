import { z } from 'zod';

/** A provider id is a short lowercase slug: it appears in routes, secret names and plugin ids. */
export const ProviderIdSchema = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/);
export type ProviderId = string;
