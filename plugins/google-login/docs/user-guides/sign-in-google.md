## Before you start

This lets people sign in to Agent Desk with their Google account. You create an OAuth client in a Google Cloud project.

## Who can do it

- In Agent Desk: a platform admin, or during first-run setup the person who holds the setup code.
- At Google: someone who can manage OAuth clients in a Google Cloud project, such as an owner or editor of it.

## Create the OAuth client

1. Open [Google Auth Platform, Clients](https://console.cloud.google.com/auth/clients) and pick your project. If Google asks you to **Get started** first, enter the app name and contact email and choose the audience: **Internal** keeps sign-in inside your Google Workspace organization; **External** in **Testing** allows only the test users you list until you publish the app.
2. Choose **Create client** and the application type **Web application**, and give it a name.
3. Under **Authorized redirect URIs** add `<PUBLIC_ORIGIN>/auth/callback/<slug>`, then choose **Create**. Google needs `https` here (except on localhost).

## Values to copy

- **Client ID**: in the **OAuth client created** dialog, or later on the client's page. Copy the whole value; it stays visible. If you cannot find the client, check the project picked at the top of the console.
- **Client secret**: in the same dialog, at once. Google does not show the full secret again after you close it. If you lost it, open the client, choose **Add secret**, copy the new one and delete the old one.

## Add the method in Agent Desk

1. Open **Login methods** and choose **Add login method** (during first-run setup the form is already on screen).
2. Pick **Google** and continue.
3. Enter a **Name**, shown on the sign-in button, and a **Slug**. The slug is the last part of the redirect URL, so it must match what you enter at the provider and it cannot change later. It is `google` unless you change it, and any other value must start with `google-`.
4. Fill in the fields and save the form.

The redirect URL is `<PUBLIC_ORIGIN>/auth/callback/<slug>`. The form shows the same one.

| Agent Desk field | Where to find it                    | Required | Secret                              |
| ---------------- | ----------------------------------- | -------- | ----------------------------------- |
| Client ID        | The client's page                   | Yes      | No                                  |
| Client secret    | The **OAuth client created** dialog | Yes      | Yes, never shown again after saving |

## Permissions

Agent Desk requests these scopes itself.

| Scope     | Why                                        |
| --------- | ------------------------------------------ |
| `openid`  | Signs the person in and gives a stable ID  |
| `email`   | Reads the email and whether it is verified |
| `profile` | Reads the person's name                    |

## Who can sign in

Adding the method does not let everyone in. A new person also needs:

- a **verified email** at Google, and
- an **invitation** to an organization in Agent Desk for that same email (platform admins need none).

A person who already signed in with another method under the same email cannot use this one to take over that account: the sign-in is refused. Signing in needs no webhook or polling, and there are no provider users to map.

## Check that it works

Sign out or open a private window. The sign-in page shows a button with the method's name. Sign in with an invited account that has a verified email.

## Expiry, replacing and removing

- A client secret stays valid until you disable or delete it in Google Cloud.
- To replace a credential, edit the method, choose **Replace** next to the stored secret, paste the new one and save.
- **Disable** hides the button. **Remove** deletes the method and its stored secret; people who signed in only with it cannot sign in by it again. The last enabled login method cannot be disabled or removed, so add another one first.

## Common errors

| Problem                                         | Fix                                                                                                             |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `redirect_uri_mismatch`                         | Add the exact redirect URL the Agent Desk form shows. Scheme, case and trailing slash must match                |
| Google says access is blocked                   | For an app in **Testing**, add the person as a test user; for **Internal**, use an account of your organization |
| `Sign-in failed`                                | Check the Client ID and secret, and that the Google account has a verified email                                |
| `No invitation found for your email`            | Ask an owner or admin of your organization to invite the email you use at the provider                          |
| The sign-in page says the email is already used | Sign in with the method you used the first time                                                                 |

## Official docs

- [Manage OAuth clients](https://support.google.com/cloud/answer/15549257), checked 2026-12-29
- [Manage app audience](https://support.google.com/cloud/answer/15549945), checked 2026-12-29
- [OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect), checked 2026-12-29
