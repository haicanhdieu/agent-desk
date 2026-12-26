import { z } from 'zod';
import { ProviderId, TriggerMode } from '../enums';
import { WebhookSetupDto } from './connections';

/** Largest `secret-file` the browser reads and sends, in bytes; equals the request value cap. */
export const SECRET_FILE_MAX_BYTES = 16384;

/** Mirrors the plugin SDK `ConnectField`. A `secret-file` is a secret the browser reads from a chosen file and sends as a string. */
export const ConnectFieldDto = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(['text', 'url', 'secret', 'secret-file']),
  example: z.string().optional(),
  accept: z.string().min(1).optional(),
  maxBytes: z.number().int().positive().optional(),
  optional: z.boolean().optional(),
  pattern: z.string().optional(),
  /** Plain text shown under the field; never markup. */
  help: z.string().min(1).optional(),
  /** An https link for the person; `url` may hold `{fieldKey}` of a text field. */
  link: z
    .object({
      label: z.string().min(1),
      url: z.string().refine((u) => u.startsWith('https://'), { message: 'link url must use https' }),
    })
    .optional(),
  /** More https links shown after `link`; a `{fieldKey}` placeholder is not resolved here. */
  moreLinks: z
    .array(
      z.object({
        label: z.string().min(1),
        url: z.string().refine((u) => u.startsWith('https://'), { message: 'link url must use https' }),
      }),
    )
    .optional(),
  messages: z
    .object({
      required: z.string().min(1).optional(),
      invalid: z.string().min(1).optional(),
      mismatch: z.string().min(1).optional(),
    })
    .optional(),
});
export type ConnectFieldDto = z.infer<typeof ConnectFieldDto>;

const methodBase = {
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
  /** The method connects a person's own credential: its webhooks are added by hand, one per repository. */
  personCredential: z.boolean().optional(),
  /** Plain text shown under the method's fields. */
  note: z.string().min(1).optional(),
};

const RegistrationLinkDto = z.object({
  label: z.string().min(1),
  help: z.string().min(1),
  url: z.string().refine((u) => u.startsWith('https://'), { message: 'link url must use https' }),
});

/** Mirrors the plugin SDK `ConnectRegistration`, with the desk's own addresses filled in: how to register the app first. */
export const ConnectRegistrationDto = z.object({
  /** Where the provider must send the person back; `value` is this desk's callback address. */
  returnAddress: z.object({ label: z.string().min(1), value: z.string().min(1), help: z.string().min(1) }),
  create: RegistrationLinkDto,
  /** `url` holds `{owner}`: the organization the person types. */
  owner: RegistrationLinkDto.optional(),
});
export type ConnectRegistrationDto = z.infer<typeof ConnectRegistrationDto>;

/** Mirrors the plugin SDK `ConnectMethod`: a redirect to the provider, or a form of fields the person fills in. */
export const ConnectMethodDto = z.discriminatedUnion('kind', [
  z.object({
    ...methodBase,
    kind: z.literal('redirect'),
    actsAsPerson: z.boolean(),
    /** Fields the person fills in before the redirect (for example an App's identity). */
    setup: z.array(ConnectFieldDto).optional(),
    /** How to register the app those fields describe, shown above them. */
    registration: ConnectRegistrationDto.optional(),
  }),
  z.object({
    ...methodBase,
    kind: z.literal('form'),
    fields: z.array(ConnectFieldDto).min(1),
    actsAsPerson: z.literal(false),
    /** An origin the person must allow at the provider; `value` defaults to the desk's own origin. */
    origin: z
      .object({ label: z.string().min(1), value: z.string().min(1).optional(), help: z.string().min(1) })
      .optional(),
    messages: z
      .object({ refused: z.object({ title: z.string().min(1), body: z.string().min(1) }).optional() })
      .optional(),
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
  /** What a person copies into the provider's webhook form; null when the provider has no webhook. */
  webhookSetup: WebhookSetupDto.nullable(),
  /** Absolute https link to this provider's setup guide. */
  docsUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith('https://'), { message: 'docsUrl must use https' })
    .nullable(),
});
export type ProviderDto = z.infer<typeof ProviderDto>;
