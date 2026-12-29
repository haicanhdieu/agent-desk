## Before you start

This lets people sign in to Agent Desk through any OpenID Connect identity provider, such as your company's. The provider must be reachable over `https` from Agent Desk and from people's browsers. For Google, Keycloak, GitHub or GitLab, use the method of that name instead.

## Who can do it

- In Agent Desk: a platform admin, or during first-run setup the person who holds the setup code.
- At your identity provider: an admin who can register applications.

## Create the client

1. In your identity provider create an OpenID Connect client for a **web application** that uses the **authorization code** flow, with a client secret (a confidential client).
2. Set its redirect URI to `<PUBLIC_ORIGIN>/auth/callback/<slug>`.
3. Allow the `openid`, `email` and `profile` scopes. Menu names differ between providers; check your provider's documentation.

## Values to copy

- **Issuer URL**: open the provider's discovery address, which ends in `/.well-known/openid-configuration` (your provider's documentation or admin gives it), and copy the `issuer` value exactly. It must be an `https` address. Do not include `/.well-known/openid-configuration`. It is public and stays readable; if it does not load, ask your provider's admin.
- **Client ID**: the client's page at your provider. Copy the whole value; it stays visible. If you cannot find the client, ask your provider's admin.
- **Client secret**: the client's page. Many providers show it only once when the client is created. If it is no longer shown, create a new secret there.

## Add the method in Agent Desk

1. Open **Login methods** and choose **Add login method** (during first-run setup the form is already on screen).
2. Pick **OpenID Connect** and continue.
3. Enter a **Name**, shown on the sign-in button, and a **Slug**. The slug is the last part of the redirect URL, so it must match what you enter at the provider and it cannot change later. It is `oidc` unless you change it, and any other value must start with `oidc-`.
4. Fill in the fields and save the form.

The redirect URL is `<PUBLIC_ORIGIN>/auth/callback/<slug>`. The form shows the same one.

| Agent Desk field | Where to find it                             | Required | Secret                              |
| ---------------- | -------------------------------------------- | -------- | ----------------------------------- |
| Issuer URL       | The `issuer` value of the discovery document | Yes      | No                                  |
| Client ID        | The client's page                            | Yes      | No                                  |
| Client secret    | The client's page                            | Yes      | Yes, never shown again after saving |

## Permissions

Agent Desk requests these scopes itself.

| Scope     | Why                                                                        |
| --------- | -------------------------------------------------------------------------- |
| `openid`  | Signs the person in and gives a stable ID                                  |
| `email`   | Reads the email and whether it is verified (`email_verified` must be true) |
| `profile` | Reads the name and username                                                |

The provider must also offer a userinfo endpoint over `https`.

## Who can sign in

Adding the method does not let everyone in. A new person also needs:

- a **verified email** at your identity provider, and
- an **invitation** to an organization in Agent Desk for that same email (platform admins need none).

A person who already signed in with another method under the same email cannot use this one to take over that account: the sign-in is refused. Signing in needs no webhook or polling, and there are no provider users to map.

## Check that it works

Sign out or open a private window. The sign-in page shows a button with the method's name. Sign in with an invited account that has a verified email.

## Expiry, replacing and removing

- Secret expiry is set by your provider. Note the date if it has one and replace the secret before then.
- To replace a credential, edit the method, choose **Replace** next to the stored secret, paste the new one and save.
- **Disable** hides the button. **Remove** deletes the method and its stored secret; people who signed in only with it cannot sign in by it again. The last enabled login method cannot be disabled or removed, so add another one first.

## Common errors

| Problem                                         | Fix                                                                                                                                                               |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The provider refuses the redirect URI           | Register the exact redirect URL the Agent Desk form shows                                                                                                         |
| `Sign-in failed`                                | Check the Issuer URL, Client ID and secret, that the discovery document loads and lists a userinfo endpoint, and that the provider sends `email_verified` as true |
| `No invitation found for your email`            | Ask an owner or admin of your organization to invite the email you use at the provider                                                                            |
| The sign-in page says the email is already used | Sign in with the method you used the first time                                                                                                                   |

## Official docs

- [OpenID Connect Discovery 1.0](https://openid.net/specs/openid-connect-discovery-1_0.html), checked 2026-12-29
