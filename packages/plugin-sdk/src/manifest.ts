import { z } from 'zod';
import { ProviderIdSchema } from './ids';
import { IntakeModeSchema } from './values';

const HttpsUrlSchema = z
  .string()
  .url()
  .refine((u) => u.startsWith('https://'), 'must be https');

export const ConnectFieldSchema = z
  .object({
    key: z.string().min(1),
    label: z.string().min(1),
    type: z.enum(['text', 'url', 'secret', 'secret-file']),
    example: z.string().optional(),
    /** File picker filter (`.pem`); `secret-file` only. */
    accept: z.string().min(1).optional(),
    /** Largest accepted file in bytes; `secret-file` only. */
    maxBytes: z.number().int().positive().optional(),
    optional: z.boolean().optional(),
    /** Plain text saying where the value comes from, shown under the field. */
    help: z.string().min(1).optional(),
    /** A link to where the value is created; https only. The url may hold `{fieldKey}` of a text field. */
    link: z.object({ label: z.string().min(1), url: HttpsUrlSchema }).optional(),
    /** More links to where the value is created or explained, shown after `link`; https only; a `{fieldKey}` placeholder is not resolved here. */
    moreLinks: z.array(z.object({ label: z.string().min(1), url: HttpsUrlSchema })).optional(),
    /** A regular expression source the value must match. */
    pattern: z.string().refine(isRegExpSource, 'not a valid regular expression').optional(),
    messages: z
      .object({
        required: z.string().min(1).optional(),
        invalid: z.string().min(1).optional(),
        mismatch: z.string().min(1).optional(),
      })
      .optional(),
  })
  .refine((f) => f.type === 'secret-file' || (f.accept === undefined && f.maxBytes === undefined), {
    message: 'accept and maxBytes only apply to a secret-file field',
  });
export type ConnectField = z.infer<typeof ConnectFieldSchema>;

const methodBase = {
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
  /** The method connects a person's own credential (a personal token), not a bot or an App. */
  personCredential: z.boolean().optional(),
  /** Plain text shown under the method's fields (what to set up at the provider first). */
  note: z.string().min(1).optional(),
};

/** A link to a provider form for a new app. The url holds each placeholder in `needs`, so the prefill is never lost. */
const registrationLink = (needs: readonly string[]) =>
  z.object({
    label: z.string().min(1),
    help: z.string().min(1),
    url: HttpsUrlSchema.refine((u) => needs.every((p) => u.includes(p)), `must hold ${needs.join(' and ')}`),
  });

/**
 * How a person registers their own app at the provider before they fill in `setup`; shown above those fields. The host
 * fills in two placeholders, URL-encoded: `{returnAddress}` (where the provider must send the person back) and
 * `{origin}` (the desk's own address).
 */
export const ConnectRegistrationSchema = z.object({
  /** What the provider calls the return address, and what to do with it on an app that already exists. */
  returnAddress: z.object({ label: z.string().min(1), help: z.string().min(1) }),
  /** Opens the provider's form for a new app with everything Agent Desk needs filled in. */
  create: registrationLink(['{returnAddress}']),
  /** The same form for an organization the person names, asked for in a field called `label`; the url also holds `{owner}`. */
  owner: registrationLink(['{returnAddress}', '{owner}']).optional(),
});
export type ConnectRegistration = z.infer<typeof ConnectRegistrationSchema>;

export const ConnectMethodSchema = z.discriminatedUnion('kind', [
  z.object({
    ...methodBase,
    kind: z.literal('redirect'),
    actsAsPerson: z.boolean(),
    /** Inputs collected before the redirect (for example a project's own App). */
    setup: z.array(ConnectFieldSchema).min(1).optional(),
    /** How to register the app those inputs describe; needs `setup`, which it is shown with. */
    registration: ConnectRegistrationSchema.optional(),
  }),
  z.object({
    ...methodBase,
    kind: z.literal('form'),
    fields: z.array(ConnectFieldSchema).min(1),
    actsAsPerson: z.literal(false),
    /** The origin the provider must allow for this host; `help` says where to enter it. */
    origin: z.object({ label: z.string().min(1), help: z.string().min(1) }).optional(),
    messages: z
      .object({
        /** Shown when the provider refuses the submitted values. */
        refused: z.object({ title: z.string().min(1), body: z.string().min(1) }).optional(),
      })
      .optional(),
  }),
]);
export type ConnectMethod = z.infer<typeof ConnectMethodSchema>;

/** Logo data is SVG path data painted by the web app, never markup, so a `<` is refused. */
const LogoPathSchema = z
  .string()
  .min(1)
  .regex(/^[^<>]*$/);

function isRegExpSource(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

export const ProviderManifestSchema = z.object({
  id: ProviderIdSchema,
  contractVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  displayName: z.string().min(1),
  logo: z.object({ viewBox: z.string().min(1), paths: z.array(LogoPathSchema) }).nullable(),
  changeRequestLabel: z.string().min(1),
  connect: z.array(ConnectMethodSchema),
  intake: z.array(IntakeModeSchema).min(1),
  offers: z.strictObject({ code: z.boolean(), board: z.boolean(), directory: z.boolean().optional() }),
  /**
   * True when the provider hands the result of a redirect connect back in the address fragment (Trello's
   * token), which a server never sees. The host then sets the return address to its web landing page, which passes the
   * values on in a request body, instead of to its own callback route. Absent means the result comes in the query.
   */
  returnsInFragment: z.boolean().optional(),
  /** RegExp sources for redaction of this provider's tokens. */
  secretShapes: z.array(z.string().refine(isRegExpSource, 'not a valid regular expression')),
  /** A short plain-text hint shown next to the webhook choice (no markup). */
  webhookTip: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^<>]*$/)
    .optional(),
  /** Where the provider's webhook setup is documented; https only. */
  docsUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith('https://'), 'must be https')
    .optional(),
  /**
   * What a person copies into the provider's own webhook settings. Provider data only: the host adds the
   * Webhook URL. `usesSecret` says whether the provider has a signing secret field to fill in.
   */
  webhookSetup: z
    .strictObject({
      values: z.array(z.strictObject({ label: z.string().min(1).max(80), value: z.string().min(1).max(500) })),
      steps: z.array(z.string().min(1).max(300)).optional(),
      usesSecret: z.boolean(),
      /**
       * Present when the provider issues the signing secret itself and the person copies it back into the host (GitLab's
       * signing token). `label` and `help` name and explain the field; `pattern` is a RegExp source the value must match,
       * `invalid` the text shown when it does not.
       */
      issuedSecret: z
        .strictObject({
          label: z.string().min(1),
          help: z.string().min(1),
          pattern: z.string().refine(isRegExpSource, 'not a valid regular expression').optional(),
          invalid: z.string().min(1).optional(),
        })
        .optional(),
      /**
       * Present when the host creates and removes the provider's webhook itself (the runtime then has `webhookAdmin`).
       * `listensFor` says what the webhook reacts to; `messages` is text per failure reason, shown instead of the
       * host's generic text.
       */
      managed: z
        .strictObject({
          listensFor: z.string().min(1),
          // The reasons the host shows text for (the contracts' ManagedWebhookReason); any other key is refused.
          messages: z
            .partialRecord(
              z.enum(['webhook_board_missing', 'webhook_secret_missing', 'webhook_unreachable', 'reauth']),
              z.string().min(1),
            )
            .optional(),
        })
        .optional(),
    })
    .optional(),
});
export type ProviderManifest = z.infer<typeof ProviderManifestSchema>;

/** The capability plugin ids a manifest stands for, e.g. `github-code`, `github-board`. */
export function capabilityPluginIds(m: ProviderManifest): string[] {
  const ids: string[] = [];
  if (m.offers.code) ids.push(`${m.id}-code`);
  if (m.offers.board) ids.push(`${m.id}-board`);
  return ids;
}
