## Before you start

This lets people sign in to Agent Desk with their GitHub account. You create a GitHub **OAuth App** for it. It is not the GitHub App that a project uses to connect repositories, and its URL differs from the connections callback `<PUBLIC_ORIGIN>/api/connections/github/callback`.

## Who can do it

- In Agent Desk: a platform admin, or during first-run setup the person who holds the setup code.
- At GitHub: you, for an app under your account, or an owner or admin of the organization the app should belong to.

## Create the OAuth App

1. In GitHub open [Developer settings](https://github.com/settings/developers) (your picture, **Settings**, **Developer settings**), then **OAuth Apps** and **New OAuth App**. For an organization, start from the organization's **Settings** instead.
2. Enter an **Application name** people will recognise. Set **Homepage URL** to `<PUBLIC_ORIGIN>`.
3. Set **Authorization callback URL** to `<PUBLIC_ORIGIN>/auth/callback/<slug>`, then choose **Register application**.

## Values to copy

- **Client ID**: on the app's page under [OAuth Apps](https://github.com/settings/developers). Copy the whole value. It stays visible, so you can come back for it. If you do not see the app, check you are under **OAuth Apps**, not **GitHub Apps**, and in the right account or organization.
- **Client secret**: on the same page, choose **Generate a new client secret** and copy the value at once. GitHub does not show it again. If you lost it, generate a new one and delete the old one.

## Add the method in Agent Desk

1. Open **Login methods** and choose **Add login method** (during first-run setup the form is already on screen).
2. Pick **GitHub** and continue.
3. Enter a **Name**, shown on the sign-in button, and a **Slug**. The slug is the last part of the redirect URL, so it must match what you enter at the provider and it cannot change later. It is `github` unless you change it, and any other value must start with `github-`.
4. Fill in the fields and save the form.

The redirect URL is `<PUBLIC_ORIGIN>/auth/callback/<slug>`. The form shows the same one.

| Agent Desk field | Where to find it                              | Required | Secret                              |
| ---------------- | --------------------------------------------- | -------- | ----------------------------------- |
| Client ID        | The OAuth App's page                          | Yes      | No                                  |
| Client secret    | **Generate a new client secret** on that page | Yes      | Yes, never shown again after saving |

## Permissions

Agent Desk requests these scopes itself; you set nothing at GitHub.

| Scope        | Why                                                         |
| ------------ | ----------------------------------------------------------- |
| `read:user`  | Reads the person's name and login                           |
| `user:email` | Reads the person's primary email and whether it is verified |

## Who can sign in

Adding the method does not let everyone in. A new person also needs:

- a **verified email** at GitHub (the primary email, set under **Settings**, **Emails**), and
- an **invitation** to an organization in Agent Desk for that same email (platform admins need none).

A person who already signed in with another method under the same email cannot use this one to take over that account: the sign-in is refused. Signing in needs no webhook or polling, and there are no provider users to map.

## Check that it works

Sign out or open a private window. The sign-in page shows a button with the method's name. Sign in with an invited account that has a verified email.

## Expiry, replacing and removing

- The client secret has no expiry date of its own.
- To replace a credential, edit the method, choose **Replace** next to the stored secret, paste the new one and save.
- **Disable** hides the button. **Remove** deletes the method and its stored secret; people who signed in only with it cannot sign in by it again. The last enabled login method cannot be disabled or removed, so add another one first.

## Common errors

| Problem                                                              | Fix                                                                                                   |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| GitHub says the redirect URI is not associated with this application | Set **Authorization callback URL** to the exact redirect URL the Agent Desk form shows, slug included |
| `Sign-in failed`                                                     | Check the Client ID and secret, and that the primary email at GitHub is verified                      |
| `No invitation found for your email`                                 | Ask an owner or admin of your organization to invite the email you use at the provider                |
| The sign-in page says the email is already used                      | Sign in with the method you used the first time                                                       |

## Official docs

- [Creating an OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app), checked 2026-12-29
- [Troubleshooting authorization request errors](https://docs.github.com/en/apps/oauth-apps/maintaining-oauth-apps/troubleshooting-authorization-request-errors), checked 2026-12-29
