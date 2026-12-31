## Before you start

This connects a project to GitHub Copilot CLI with a GitHub token: a fine-grained personal access token with the **Copilot Requests** permission. The token belongs to one person, and all the project's runs use that person's Copilot plan and count against its limits. Runs show token counts, not cost. To use your own model provider instead, choose **API endpoint and key**.

This token is separate from the project's GitHub connection. It does not give the project access to your repositories, and it does not change whose name appears on comments and pull requests. Those come from the project's code and board connections.

These steps are written from GitHub's documents and tested against stand-in GitHub servers, not checked with a real account.

## Who can do it

- In Agent Desk: a project Owner or Admin.
- At GitHub: a person with an active Copilot subscription, for their own token. If your organization or enterprise has turned Copilot CLI off, you cannot use it; ask its owner.

## Create the token

1. Open [New fine-grained token](https://github.com/settings/personal-access-tokens/new).
2. Enter a **Token name** and choose an **Expiration**.
3. Under **Resource owner**, choose your personal account, not an organization.
4. Under **Permissions**, add the account permission **Copilot Requests**.
5. Select **Generate token** and copy it.

Classic tokens, which start with `ghp_`, do not work.

## Enter it in Agent Desk

- **GitHub token**: the value shown after **Generate token** on [New fine-grained token](https://github.com/settings/personal-access-tokens/new). Copy all of it; GitHub shows it only once. If you lost it, generate a new one.

| Agent Desk field | Where to find it                       | Required | Secret |
| ---------------- | -------------------------------------- | -------- | ------ |
| Name             | You choose it                          | Yes      | No     |
| Account label    | You choose it, for example Work        | No       | No     |
| GitHub token     | GitHub, **Fine-grained tokens**        | Yes      | Yes    |
| Default model    | Pick it on the form, or leave it empty | No       | No     |

The token is secret. After you save it, it is never shown again.

1. In the project, open **Connections**, add a connector and choose GitHub Copilot CLI.
2. Enter a **Name**, and under **Authentication** choose **GitHub token**.
3. Paste the token, pick a **Default model** if you want one and select **Save agent**.

During project setup the form is the **Add your agent** step: pick GitHub Copilot CLI under **Agent**, choose **GitHub token** under **Credential type**, paste the token, pick the **Default model** and select **Continue**. There is no **Name** or **Account label** field there.

The models offered are a fixed list, and you can also type another model name. Which models your plan allows shows only when a run starts.

## Session sync stays off

On its own, Copilot CLI can upload a session to the GitHub account of the token's owner. A project's conversation belongs to the project, so Agent Desk turns session sync off for every run. Do not turn it on in the run's terminal: a copy already uploaded stays in the token owner's account.

## Permissions

The token needs only **Copilot Requests**. Add no repository permissions: repository access comes from the project's code connection.

## Triggers and people

The agent has no polling or webhook setting, and no provider users to map. Those belong to the project's code and board connections.

## Check that it works

A GitHub token cannot be tested on its own, so the agent shows **Not checkable**. Start a run with this agent and see that it begins to work.

## Expiry, replacing and removing

- A token stops working at its expiry date or when it is deleted at GitHub. Create a new one, edit the agent, select **Replace** and paste it.
- To stop using it, delete the agent on **Connections**. Deleting is refused for the default or only agent, while a spawner names the agent, or while a run still needs it. Then delete the token at GitHub.

## Common errors

| Problem                                     | Fix                                                                                                                                                                              |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A run fails at start                        | A project variable has the same name as the credential variable, `COPILOT_GITHUB_TOKEN`. Remove it                                                                               |
| The run's terminal asks you to sign in      | GitHub refused the token: it is expired, classic, copied only in part or lacks **Copilot Requests**. Replace it on the agent. The run shows as needing you after about 5 minutes |
| A run needs you but asked nothing           | Check the run's terminal for a sign-in, rate limit or model name message                                                                                                         |
| Runs stop on a rate limit or a used-up plan | Wait for the limit to reset, or check the token owner's Copilot plan                                                                                                             |
| Runs cannot use a model                     | Pick another model, or check that the token owner's plan allows it                                                                                                               |

Agent Desk marks the repository folder as trusted, so the repository's own hooks, skills and MCP servers load in a run. They and the repository's own commands see the run's values too, so connect only repositories you trust with them.

## Official docs

- [Authenticating GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli), checked 2026-12-31
- [GitHub Copilot CLI](https://github.com/github/copilot-cli), checked 2026-12-31
