## Before you start

This lets people sign in to Agent Desk with their GitLab account, on gitlab.com or a self-hosted GitLab. You create a GitLab OAuth application for it.

## Who can do it

- In Agent Desk: a platform admin, or during first-run setup the person who holds the setup code.
- At GitLab: you, for an application under your own account. Some instances turn this off; then ask a GitLab administrator.

## Create the application

1. In GitLab select your picture, **Edit profile**, then **Access**, **Applications** in the left sidebar, and **Add new application** (older versions list **Applications** directly in the sidebar).
2. Enter a **Name** people will recognise.
3. Set **Redirect URI** to `<PUBLIC_ORIGIN>/auth/callback/<slug>`.
4. Keep **Confidential** ticked, tick only the `read_user` scope, and save.

## Values to copy

- **Application ID**: on the page of the saved application. Copy the whole value. It stays visible on that page. If you cannot find the application, check you are signed in as the account that created it, or create a new one.
- **Secret**: on the same page, choose **Copy** right after saving. GitLab shows it only then. If it is gone, choose **Renew secret** and copy the new one; the old one stops working at once.
- **GitLab address**: optional. Leave it empty for gitlab.com. For a self-hosted GitLab, copy the start of the address bar, such as `https://gitlab.example.com`. It must be `https` and reachable from Agent Desk and from people's browsers. If you do not know it, ask your GitLab administrator.

## Add the method in Agent Desk

1. Open **Login methods** and choose **Add login method** (during first-run setup the form is already on screen).
2. Pick **GitLab** and continue.
3. Enter a **Name**, shown on the sign-in button, and a **Slug**. The slug is the last part of the redirect URL, so it must match what you enter at the provider and it cannot change later. It is `gitlab` unless you change it, and any other value must start with `gitlab-`.
4. Fill in the fields and save the form.

The redirect URL is `<PUBLIC_ORIGIN>/auth/callback/<slug>`. The form shows the same one.

| Agent Desk field | Where to find it                           | Required | Secret                              |
| ---------------- | ------------------------------------------ | -------- | ----------------------------------- |
| Application ID   | The application's page                     | Yes      | No                                  |
| Secret           | The application's page, right after saving | Yes      | Yes, never shown again after saving |
| GitLab address   | Your GitLab's address                      | No       | No                                  |

## Permissions

| Scope       | Why                                  |
| ----------- | ------------------------------------ |
| `read_user` | Reads the person's profile and email |

## Who can sign in

Adding the method does not let everyone in. A new person also needs:

- a **verified email** at GitLab (a confirmed email address), and
- an **invitation** to an organization in Agent Desk for that same email (platform admins need none).

A person who already signed in with another method under the same email cannot use this one to take over that account: the sign-in is refused. Signing in needs no webhook or polling, and there are no provider users to map.

## Check that it works

Sign out or open a private window. The sign-in page shows a button with the method's name. Sign in with an invited account that has a verified email.

## Expiry, replacing and removing

- Renew the secret in GitLab when you want to rotate it.
- To replace a credential, edit the method, choose **Replace** next to the stored secret, paste the new one and save.
- **Disable** hides the button. **Remove** deletes the method and its stored secret; people who signed in only with it cannot sign in by it again. The last enabled login method cannot be disabled or removed, so add another one first.

## Common errors

| Problem                                         | Fix                                                                                                                  |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| GitLab says the redirect URI is not valid       | Set **Redirect URI** to the exact redirect URL the Agent Desk form shows                                             |
| `Sign-in failed`                                | Check the Application ID and Secret, that the scope `read_user` is ticked, and that the email at GitLab is confirmed |
| A self-hosted GitLab cannot be reached          | Check the address starts with `https://` and is open to Agent Desk                                                   |
| `No invitation found for your email`            | Ask an owner or admin of your organization to invite the email you use at the provider                               |
| The sign-in page says the email is already used | Sign in with the method you used the first time                                                                      |

## Official docs

- [Configure GitLab as an OAuth 2.0 authentication identity provider](https://docs.gitlab.com/integration/oauth_provider/), checked 2026-12-29
