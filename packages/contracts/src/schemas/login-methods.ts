import { z } from 'zod';
import { ProviderId } from '../enums';
import { ConnectFieldDto } from './providers';

const httpsUrl = z.string().refine((u) => u.startsWith('https://'), { message: 'url must use https' });

/** A login plugin the platform can offer: the form to fill in and the guidance shown next to it. */
export const LoginPluginDto = z.object({
  id: ProviderId,
  displayName: z.string().min(1),
  logo: z.string().min(1),
  fields: z.array(ConnectFieldDto),
  guidance: z.object({
    steps: z.array(z.string().min(1)),
    docsUrl: httpsUrl,
    links: z.array(z.object({ label: z.string().min(1), url: httpsUrl })).optional(),
  }),
  /** The redirect URI template; `{slug}` is replaced with the method's slug. */
  callbackUrl: z.string().min(1),
  /** The setup guide in Markdown; `<slug>` is filled by the caller. */
  guide: z.string().min(1).optional(),
});
export type LoginPluginDto = z.infer<typeof LoginPluginDto>;

const configValues = z.record(z.string(), z.string());

/** A configured login method. Secret values are never returned: `secretsSet` lists the keys that have one. */
export const LoginMethodDto = z.object({
  id: z.uuid(),
  pluginId: ProviderId,
  slug: ProviderId,
  name: z.string().min(1),
  enabled: z.boolean(),
  config: configValues,
  secretsSet: z.array(z.string()),
  callbackUrl: z.string().min(1),
  updatedAt: z.string(),
  updatedBy: z.string().nullable(),
});
export type LoginMethodDto = z.infer<typeof LoginMethodDto>;

const loginMethodName = z.string().min(1).max(80);

/** The slug-versus-plugin rule needs the plugin id, so the API enforces it, not this schema. */
export const CreateLoginMethodRequest = z.object({
  pluginId: ProviderId,
  slug: ProviderId,
  name: loginMethodName,
  config: configValues,
  secrets: configValues,
});
export type CreateLoginMethodRequest = z.infer<typeof CreateLoginMethodRequest>;

/** At least one key; `secrets` replaces only the keys sent; the slug never changes. */
export const UpdateLoginMethodRequest = z
  .strictObject({
    name: loginMethodName.optional(),
    enabled: z.boolean().optional(),
    config: configValues.optional(),
    secrets: configValues.optional(),
  })
  .refine((body) => Object.values(body).some((v) => v !== undefined), {
    message: 'send at least one field to change',
  });
export type UpdateLoginMethodRequest = z.infer<typeof UpdateLoginMethodRequest>;
