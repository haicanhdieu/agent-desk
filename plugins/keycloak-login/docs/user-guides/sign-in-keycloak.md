## Before you start

This lets people sign in to Agent Desk with an account of one Keycloak realm. You create a client in that realm. Your Keycloak server must be reachable over `https` from Agent Desk and from people's browsers.

## Who can do it

- In Agent Desk: a platform admin, or during first-run setup the person who holds the setup code.
- At Keycloak: an admin of the realm. If that is not you, send this guide to your Keycloak admin.

## Create the client

1. Open the Keycloak admin console and pick your realm (not `master`).
2. Choose **Clients**, then **Create client**. Keep **Client type** as **OpenID Connect** and enter a **Client ID**, such as `agent-desk`.
3. Under **Capability config** turn **Client authentication** on and keep **Standard flow** ticked.
4. Under **Login settings** set **Valid redirect URIs** to `<PUBLIC_ORIGIN>/auth/callback/<slug>`, then save. Do not use a wildcard.

## Values to copy

- **Keycloak address**: the start of the admin console's address, such as `https://sso.example.com`, without `/realms` and anything after it (keep a path such as `/auth` if yours has one before `/realms`). It must be `https`. If you are not sure, ask your Keycloak admin.
- **Realm**: the realm's name as shown in the realm selector, also the part after `/realms/` in its addresses. Names are case-sensitive. It stays visible. If the realm is not listed, ask your Keycloak admin.
- **Client ID**: the client's **Settings** tab. Copy the value you entered; it stays visible. If the client is not listed, check the selected realm.
- **Client secret**: the client's **Credentials** tab; copy it with the copy button. It stays visible there. If there is no **Credentials** tab, **Client authentication** is off: turn it on and save.

## Add the method in Agent Desk

1. Open **Login methods** and choose **Add login method** (during first-run setup the form is already on screen).
2. Pick **Keycloak** and continue.
3. Enter a **Name**, shown on the sign-in button, and a **Slug**. The slug is the last part of the redirect URL, so it must match what you enter at the provider and it cannot change later. It is `keycloak` unless you change it, and any other value must start with `keycloak-`.
4. Fill in the fields and save the form.

The redirect URL is `<PUBLIC_ORIGIN>/auth/callback/<slug>`. The form shows the same one.

| Agent Desk field | Where to find it                               | Required | Secret                              |
| ---------------- | ---------------------------------------------- | -------- | ----------------------------------- |
| Keycloak address | The admin console's address, without `/realms` | Yes      | No                                  |
| Realm            | The realm selector                             | Yes      | No                                  |
| Client ID        | The client's **Settings** tab                  | Yes      | No                                  |
| Client secret    | The client's **Credentials** tab               | Yes      | Yes, never shown again after saving |

## Permissions

Agent Desk requests these scopes itself; they are standard client scopes of Keycloak.

| Scope     | Why                                        |
| --------- | ------------------------------------------ |
| `openid`  | Signs the person in and gives a stable ID  |
| `email`   | Reads the email and whether it is verified |
| `profile` | Reads the name and username                |

## Who can sign in

Adding the method does not let everyone in. A new person also needs:

- a **verified email** at Keycloak (**Users**, the user, **Email verified** on), and
- an **invitation** to an organization in Agent Desk for that same email (platform admins need none).

A person who already signed in with another method under the same email cannot use this one to take over that account: the sign-in is refused. Signing in needs no webhook or polling, and there are no provider users to map.

## Check that it works

Sign out or open a private window. The sign-in page shows a button with the method's name. Sign in with an invited account that has a verified email.

## Expiry, replacing and removing

- The client secret does not expire by default. If you regenerate it in **Credentials**, replace it here.
- To replace a credential, edit the method, choose **Replace** next to the stored secret, paste the new one and save.
- **Disable** hides the button. **Remove** deletes the method and its stored secret; people who signed in only with it cannot sign in by it again. The last enabled login method cannot be disabled or removed, so add another one first.

## Common errors

| Problem                                         | Fix                                                                                           |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Keycloak says `Invalid parameter: redirect_uri` | Add the exact redirect URL the Agent Desk form shows to **Valid redirect URIs**               |
| `Sign-in failed`                                | Check the address and realm, the Client ID and secret, and that the user has a verified email |
| `No invitation found for your email`            | Ask an owner or admin of your organization to invite the email you use at the provider        |
| The sign-in page says the email is already used | Sign in with the method you used the first time                                               |

## Official docs

- [Keycloak Server Administration Guide, managing OpenID Connect clients](https://www.keycloak.org/docs/latest/server_admin/index.html), checked 2026-12-29
