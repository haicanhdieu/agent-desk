import { SignInMethodsDto } from '@agentdesk/contracts';
import type { SignInMethodView } from '@/components/SignInMethodRow';

// The sign-in methods the sign-in page offers (`GET /api/auth-methods`) and the ones a person has added on Profile.

/** The default deployment: GitHub only. */
export const signInMethodsGithubOnly: SignInMethodsDto = SignInMethodsDto.parse({ github: true, oidc: [] });

/** An operator configured one OIDC identity provider next to GitHub. */
export const signInMethodsSeveral: SignInMethodsDto = SignInMethodsDto.parse({
  github: true,
  oidc: [{ id: 'acme-sso', name: 'Acme SSO' }],
});

/** Profile, Sign-in methods: GitHub is added; Acme SSO is offered. */
export const profileSignInMethods: SignInMethodView[] = [
  { id: 'github', name: 'GitHub', added: true },
  { id: 'acme-sso', name: 'Acme SSO', added: false },
];
