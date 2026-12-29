## Before you start

This connects a project to GitHub with a GitHub App that you create for the project. Comments and pull requests show the App's name, not yours. To have Agent Desk act as you instead, use the **Personal access token** choice.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At GitHub: anyone can create an App under their own account. To create one under an organization you need to be an organization owner or an App manager. Installing it on an organization can need the approval of an organization owner.

## Create the App at GitHub

1. Open [New GitHub App](https://github.com/settings/apps/new) (**Settings**, **Developer settings**, **GitHub Apps**, **New GitHub App**). For organization repositories, create the App under the organization (the organization's **Settings**, **Developer settings**) or choose **Any account** under **Where can this GitHub App be installed?**
2. Enter a **GitHub App name**.
3. Fill in these values:

| GitHub field        | Value                                                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Homepage URL        | `<PUBLIC_ORIGIN>`                                                                                                       |
| Callback URL        | `<PUBLIC_ORIGIN>/api/connections/github/callback`. Needed only if you fill in Client ID and Client secret in Agent Desk |
| Setup URL           | Optional. Use the same URL as the Callback URL                                                                          |
| Webhook, **Active** | Off when you create the App. Polling needs no webhook                                                                   |

The Setup URL is optional: without it, Agent Desk finds the installation itself.

4. Under **Permissions**, set:

| Permission                | Access         | Why                                                 |
| ------------------------- | -------------- | --------------------------------------------------- |
| Repository: Contents      | Read and write | Clone the repository and push branches              |
| Repository: Issues        | Read and write | Read tickets and comments, and post replies         |
| Repository: Pull requests | Read and write | Open pull requests and comment on them              |
| Repository: Metadata      | Read-only      | GitHub requires it                                  |
| Organization: Members     | Read-only      | List the organization's people under Provider users |

5. Under **Where can this GitHub App be installed?**, choose **Only on this account** unless the repositories belong to another account.
6. Select **Create GitHub App**.

## Collect the values

Open the App's settings from [GitHub Apps](https://github.com/settings/apps) and select **Edit**. For an organization App, open it in the organization's **Developer settings**.

- **App ID**: in the App's **General** settings, next to "App ID". Copy the number. It is not the Client ID. It can be read at any time.
- **App slug**: the last part of the App's public address, `https://github.com/apps/<your-app-slug>` (the **Public link** in **General**). Copy only the part after `/apps/`, not the display name. It can be read at any time.
- **Private key**: under **Private keys** (newer GitHub screens: **Credentials**, **Key pairs**), select **Generate a private key** (or **New key**). GitHub downloads a `.pem` file, and that file is the only copy. Upload it as it is. If you lost it, generate a new one and delete the old one.
- **Client ID**: in **General**. Copy it. It can be read at any time. Optional.
- **Client secret**: in **General**, next to **Client secrets**, select **Generate a new client secret** and copy the value right away: it is not shown in full again. If you lost it, generate a new one. Optional.

| Agent Desk field | Required | Secret |
| ---------------- | -------- | ------ |
| App ID           | Yes      | No     |
| App slug         | Yes      | No     |
| Private key      | Yes      | Yes    |
| Client ID        | No       | No     |
| Client secret    | No       | Yes    |

Leaving **Client ID** and **Client secret** empty is the simplest setup. Fill in both or neither. With them, GitHub asks you to authorize the App while connecting, which proves you can see the installation.

## Connect and install

1. In the project, open **Connections**, choose **Add connector**, and choose GitHub, then **GitHub App**.
2. Enter the values and continue to GitHub.
3. If the App is not installed yet, GitHub opens in a new tab. Choose the account, then **All repositories** or **Only select repositories**, and select **Install**. Keep the Agent Desk page open: it connects by itself.
4. If you are not allowed to install it, GitHub offers to send a request. An organization owner has to approve it, and Agent Desk waits.

This connection address (`/api/connections/github/callback`) is not the sign-in address. Signing in with GitHub uses a different App and the address `<PUBLIC_ORIGIN>/auth/callback/` followed by the login method's slug.

## Polling or webhook

Polling works with no extra setup: comments are noticed at the next check. For instant delivery, add a webhook after you have connected:

1. On **Connections**, open the menu of the GitHub connection and choose **Configure webhook**.
2. Select **Generate** (or type your own secret of at least 16 characters), copy the secret and the **Webhook URL**, and save.
3. In the App's settings, under **Webhook**, tick **Active**, paste the **Webhook URL** and the secret into **Webhook secret**. The content type must be `application/json`; set it if GitHub shows the choice.
4. In the App's **Permissions & events**, under **Subscribe to events**, tick **Issue comment** (Agent Desk calls it **Issue comments**), and save.
5. On **Sources**, edit the Repository or Board and choose **Webhook** as its trigger mode.

## Check that it works

The connection is listed on **Connections**. On **Sources**, choose it and pick a repository. Then comment one of the project's commands, for example `/code-review`, on an issue or pull request. A run starts.

## Map people

Open **Provider users** from the connection's menu and map each GitHub user to an Agent Desk member. A comment from an unmapped person starts no run. Only repository owners, organization members and collaborators can start runs.

## Expiry, replacing and disconnecting

- A private key does not expire. To replace it, generate a new one, choose **Reconnect** in the connection's menu, upload it, then delete the old key at GitHub.
- To replace the client secret, generate a new one and **Reconnect**.
- To disconnect, choose **Disconnect** in the connection's menu. It is refused while runs of the project are in progress. Then uninstall the App at GitHub, or delete it, if you no longer need it.

## Common errors

| Problem                                                                | Fix                                                                                                                                  |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| GitHub says the `redirect_uri` is not associated with this application | Add `<PUBLIC_ORIGIN>/api/connections/github/callback` to the App's **Callback URL** list, or leave Client ID and Client secret empty |
| "This slug does not match the App ID."                                 | Copy the part after `/apps/` in the public link of the same App as the App ID                                                        |
| The key is refused                                                     | Upload the `.pem` file downloaded from this App, not a client secret or another App's key                                            |
| Waiting for an approval                                                | Ask an organization owner to approve the installation request                                                                        |
| A repository is missing from the list                                  | In the installation's settings on GitHub, add the repository                                                                         |

## Official docs

- [Registering a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app), checked 2026-12-29
- [About the user authorization callback URL](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-user-authorization-callback-url), checked 2026-12-29
- [About the setup URL](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url), checked 2026-12-29
- [Managing private keys for GitHub Apps](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps), checked 2026-12-29
- [Installing your own GitHub App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app), checked 2026-12-29
