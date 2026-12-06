import { z } from 'zod';

/** Which sign-in methods the sign-in page offers. */
export const SignInMethodsDto = z.object({
  github: z.boolean(),
  oidc: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type SignInMethodsDto = z.infer<typeof SignInMethodsDto>;
