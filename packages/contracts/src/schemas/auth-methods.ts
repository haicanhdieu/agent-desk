import { z } from 'zod';

/** Public: what the sign-in page offers. `setupRequired` is true before the first login method exists. */
export const SignInMethodsDto = z.object({
  setupRequired: z.boolean(),
  methods: z.array(z.object({ id: z.string(), name: z.string(), pluginId: z.string(), logo: z.string() })),
});
export type SignInMethodsDto = z.infer<typeof SignInMethodsDto>;
