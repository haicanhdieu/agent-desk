import { z } from 'zod';
import { ProviderId, TriggerMode } from '../enums';

export const ConnectFieldDto = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(['text', 'url', 'secret']),
  example: z.string().optional(),
});
export type ConnectFieldDto = z.infer<typeof ConnectFieldDto>;

const methodBase = { id: z.string().min(1), label: z.string().min(1), description: z.string().min(1) };

/** Mirrors the plugin SDK `ConnectMethod`: a redirect to the provider, or a form of fields the person fills in. */
export const ConnectMethodDto = z.discriminatedUnion('kind', [
  z.object({ ...methodBase, kind: z.literal('redirect'), actsAsPerson: z.boolean() }),
  z.object({
    ...methodBase,
    kind: z.literal('form'),
    fields: z.array(ConnectFieldDto).min(1),
    actsAsPerson: z.literal(false),
  }),
]);
export type ConnectMethodDto = z.infer<typeof ConnectMethodDto>;

export const ProviderDto = z.object({
  id: ProviderId,
  displayName: z.string().min(1),
  /** SVG path data the web app paints; never markup. */
  logo: z.object({ viewBox: z.string().min(1), paths: z.array(z.string()) }).nullable(),
  changeRequestLabel: z.string().min(1),
  capabilities: z.object({
    code: z.boolean(),
    board: z.boolean(),
    identity: z.boolean(),
    directory: z.boolean().default(false),
  }),
  connect: z.array(ConnectMethodDto),
  intake: z.array(TriggerMode),
  /** One short plain-text tip about this provider's webhooks; never markup. */
  webhookTip: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^<>]*$/)
    .nullable(),
  /** Absolute https link to this provider's setup guide. */
  docsUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith('https://'), { message: 'docsUrl must use https' })
    .nullable(),
});
export type ProviderDto = z.infer<typeof ProviderDto>;
